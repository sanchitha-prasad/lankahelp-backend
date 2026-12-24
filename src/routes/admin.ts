import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { isSmsConfigured, sendNotifySms } from "../lib/sms.js";

export const adminRouter = Router();

function signToken(email: string): string {
  const secret = process.env.JWT_SECRET || "dev-secret";
  const payload = Buffer.from(JSON.stringify({ email, exp: Date.now() + 12 * 3600 * 1000 })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyToken(token: string): boolean {
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return false;
  const secret = process.env.JWT_SECRET || "dev-secret";
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  if (sig !== expected) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: number };
    return !!parsed.exp && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const auth = req.headers.authorization;
  const token = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!verifyToken(token)) return res.status(401).json({ error: "Admin login required" });
  next();
}

adminRouter.post("/login", (req, res) => {
  const schema = z.object({ email: z.string().email(), password: z.string().min(1) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter valid email and password" });

  const expectedEmail = process.env.ADMIN_EMAIL || "admin@lankahelp.lk";
  const expectedPass = process.env.ADMIN_PASSWORD || "Admin@1234";
  if (parsed.data.email !== expectedEmail || parsed.data.password !== expectedPass) {
    return res.status(401).json({ error: "Invalid admin email or password" });
  }
  res.json({ ok: true, token: signToken(parsed.data.email), email: parsed.data.email });
});

adminRouter.get("/overview", requireAdmin, async (_req, res) => {
  const [providers, jobs, txns, safetyEvents] = await Promise.all([
    prisma.provider.findMany({ select: { id: true, name: true, kycStatus: true, online: true, walletAvailable: true, walletCredit: true } }),
    prisma.job.findMany({
      include: { provider: { select: { name: true } }, service: { select: { title: true } }, quoteItems: true },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
    prisma.walletTxn.findMany({
      include: { provider: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
    prisma.safetyEvent.findMany({ orderBy: { createdAt: "desc" }, take: 20 }),
  ]);

  const completedJobs = jobs.filter((j) => j.status === "COMPLETED");
  const commissionEarned = txns
    .filter((t) => t.kind === "COMMISSION" || t.kind === "FEE")
    .reduce((sum, t) => sum + Math.abs(t.amount), 0);
  const trustFeesEarned = completedJobs.reduce((sum, j) => sum + j.trustFee, 0);
  const gmv = completedJobs.reduce((sum, j) => sum + j.totalPrice, 0);
  const providerPayoutsOwed = providers.reduce((sum, p) => sum + p.walletAvailable, 0);
  const providerCreditTotal = providers.reduce((sum, p) => sum + p.walletCredit, 0);

  res.json({
    stats: {
      totalProviders: providers.length,
      verifiedProviders: providers.filter((p) => p.kycStatus === "VERIFIED_PRO").length,
      onlineProviders: providers.filter((p) => p.online).length,
      totalJobs: jobs.length,
      completedJobs: completedJobs.length,
      gmv,
      commissionEarned,
      trustFeesEarned,
      platformRevenue: commissionEarned + trustFeesEarned,
      providerPayoutsOwed,
      providerCreditTotal,
      sosCount: safetyEvents.length,
    },
    recentJobs: jobs,
    recentTxns: txns,
    safetyEvents,
  });
});

adminRouter.get("/kyc", requireAdmin, async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  const where = status
    ? { kycStatus: status }
    : { kycStatus: { in: ["PENDING_REVIEW", "VERIFIED_PRO", "ACTION_REQUIRED"] } };

  const providers = await prisma.provider.findMany({
    where,
    orderBy: { updatedAt: "desc" },
  });
  res.json({ providers });
});

adminRouter.patch("/kyc/:providerId", requireAdmin, async (req, res) => {
  const schema = z.object({
    decision: z.enum(["VERIFIED_PRO", "ACTION_REQUIRED"]),
    badges: z.array(z.string()).optional(),
    notes: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid KYC decision" });

  const badges = parsed.data.badges ?? (parsed.data.decision === "VERIFIED_PRO" ? ["NIC_VERIFIED"] : []);
  const updated = await prisma.provider.update({
    where: { id: String(req.params.providerId) },
    data: {
      kycStatus: parsed.data.decision,
      badges: JSON.stringify(badges),
      kycNotes: parsed.data.notes ?? null,
    },
    include: { user: true },
  });

  if (isSmsConfigured() && updated.user?.phone) {
    const msg =
      parsed.data.decision === "VERIFIED_PRO"
        ? `LankaHelp: Congratulations ${updated.name}! Your KYC verification is approved. You can now go online.`
        : `LankaHelp: Your KYC needs an update (${parsed.data.notes || "re-upload clearer photos"}). Open Verification to resubmit.`;
    sendNotifySms(updated.user.phone, msg).catch((e) => console.error("KYC SMS error:", e));
  }

  res.json({ ok: true, provider: updated });
});

adminRouter.get("/payouts", requireAdmin, async (_req, res) => {
  const payouts = await prisma.payoutRequest.findMany({
    include: { provider: { select: { name: true, user: { select: { phone: true } } } } },
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    take: 100,
  });
  res.json({ payouts });
});

adminRouter.patch("/payouts/:id", requireAdmin, async (req, res) => {
  const schema = z.object({ reference: z.string().optional() });
  const parsed = schema.safeParse(req.body);
  const reference = parsed.success ? parsed.data.reference?.trim() : undefined;

  const updated = await prisma.payoutRequest.update({
    where: { id: String(req.params.id) },
    data: { status: "PAID", reference: reference || null, paidAt: new Date() },
    include: { provider: { include: { user: true } } },
  });

  if (isSmsConfigured() && updated.provider.user?.phone) {
    sendNotifySms(
      updated.provider.user.phone,
      `LankaHelp: Your CEFT payout of LKR ${updated.amount.toLocaleString("en-LK")} has been sent to ${updated.bankName} (${updated.bankAccountNo}).`
    ).catch((e) => console.error("Payout SMS error:", e));
  }

  res.json({ ok: true, payout: updated });
});
