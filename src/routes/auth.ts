import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { isSmsConfigured, sendNotifySms } from "../lib/sms.js";
import { normalizeSLPhone, randomPin } from "../lib/validators.js";

export const authRouter = Router();

// In-memory OTP rate limiter: phone -> timestamps (ms)
const otpHistory = new Map<string, number[]>();
const COOLDOWN_MS = 60 * 1000;
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 3;

const sendSchema = z.object({
  phone: z.string().min(9),
  role: z.enum(["CUSTOMER", "PROVIDER"]).default("CUSTOMER"),
});

authRouter.post("/otp/send", async (req, res) => {
  const parsed = sendSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid phone payload" });

  const phone = normalizeSLPhone(parsed.data.phone);
  if (!phone) return res.status(400).json({ error: "Enter a valid Sri Lankan mobile number (+94 7X XXX XXXX)" });

  const now = Date.now();
  const recent = (otpHistory.get(phone) ?? []).filter((ts) => now - ts < WINDOW_MS);
  const last = recent[recent.length - 1];
  if (last && now - last < COOLDOWN_MS) {
    const waitSec = Math.ceil((COOLDOWN_MS - (now - last)) / 1000);
    return res.status(429).json({ error: `Please wait ${waitSec}s before requesting another OTP.` });
  }
  if (recent.length >= MAX_PER_WINDOW) {
    return res.status(429).json({ error: "Too many OTP requests. Please try again in 10 minutes." });
  }
  otpHistory.set(phone, [...recent, now]);

  const otp = randomPin();
  const otpExpiresAt = new Date(Date.now() + 5 * 60 * 1000);

  await prisma.user.upsert({
    where: { phone },
    update: { otpCode: otp, otpExpiresAt },
    create: { phone, role: parsed.data.role, otpCode: otp, otpExpiresAt },
  });

  const isTestMode = process.env.APP_MODE === "test";

  if (!isTestMode && !isSmsConfigured()) {
    return res.status(503).json({
      error: "Live SMS gateway (NOTIFY_LK_API_KEY) is not configured. Set APP_MODE=test in backend .env for local testing.",
    });
  }

  // Send real SMS via Notify.lk when configured
  if (isSmsConfigured()) {
    try {
      await sendNotifySms(phone, `Your LankaHelp verification code is ${otp}. Valid for 5 minutes.`);
    } catch (err) {
      console.error("Notify.lk SMS error:", err);
      if (!isTestMode) {
        return res.status(502).json({ error: err instanceof Error ? err.message : "Failed to send SMS OTP" });
      }
    }
  }

  res.json({
    ok: true,
    phone,
    // Exposed ONLY in APP_MODE=test, never in production/live mode
    ...(isTestMode ? { devOtp: otp } : {}),
  });
});

const verifySchema = z.object({
  phone: z.string().min(9),
  otp: z.string().length(4),
  role: z.enum(["CUSTOMER", "PROVIDER"]).default("CUSTOMER"),
});

authRouter.post("/otp/verify", async (req, res) => {
  const parsed = verifySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid OTP payload" });

  const phone = normalizeSLPhone(parsed.data.phone);
  if (!phone) return res.status(400).json({ error: "Invalid Sri Lankan phone number" });

  const user = await prisma.user.findUnique({ where: { phone }, include: { provider: { include: { services: true } } } });
  if (!user || !user.otpCode || user.otpCode !== parsed.data.otp) {
    return res.status(401).json({ error: "Incorrect OTP" });
  }
  if (user.otpExpiresAt && user.otpExpiresAt < new Date()) {
    return res.status(401).json({ error: "OTP expired" });
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { otpCode: null, otpExpiresAt: null, role: parsed.data.role === "PROVIDER" ? "PROVIDER" : user.role },
  });

  let provider = user.provider;
  if (parsed.data.role === "PROVIDER" && !provider) {
    provider = await prisma.provider.create({
      data: {
        userId: user.id,
        name: "",
        initials: "PR",
        kycStatus: "NOT_STARTED",
      },
      include: { services: true },
    });
  }

  res.json({ ok: true, user: { id: user.id, phone: user.phone, role: user.role }, provider });
});
