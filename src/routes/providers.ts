import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { haversineKm, validateNIC } from "../lib/validators.js";

export const providersRouter = Router();

/** List providers sorted by online status & distance */
providersRouter.get("/", async (req, res) => {
  const lat = req.query.lat ? Number(req.query.lat) : 6.9271;
  const lng = req.query.lng ? Number(req.query.lng) : 79.8612;
  const cat = typeof req.query.cat === "string" ? req.query.cat : undefined;

  const providers = await prisma.provider.findMany({
    where: { walletCredit: { gt: 0 } },
    include: { services: true },
  });

  const filtered = providers
    .filter((p) => !cat || cat === "all" || p.services.some((s) => s.categoryId === cat))
    .map((p) => ({
      ...p,
      badges: JSON.parse(p.badges) as string[],
      distanceKm: Number(haversineKm(lat, lng, p.baseLat, p.baseLng).toFixed(2)),
    }))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.distanceKm - b.distanceKm);

  res.json({ providers: filtered });
});

providersRouter.get("/:id", async (req, res) => {
  const p = await prisma.provider.findUnique({
    where: { id: req.params.id },
    include: { services: true },
  });
  if (!p) return res.status(404).json({ error: "Provider not found" });
  res.json({ ...p, badges: JSON.parse(p.badges) as string[] });
});

const profileSchema = z.object({
  providerId: z.string(),
  name: z.string().min(2).optional(),
  bio: z.string().optional(),
  vehiclePlate: z.string().optional(),
  emergencyContact: z.string().optional(),
  bankName: z.string().optional(),
  bankAccountNo: z.string().optional(),
  bankHolder: z.string().optional(),
  online: z.boolean().optional(),
  baseTown: z.string().optional(),
  baseLat: z.number().optional(),
  baseLng: z.number().optional(),
  radiusKm: z.number().int().min(1).max(100).optional(),
});

providersRouter.put("/me", async (req, res) => {
  const parsed = profileSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { providerId, ...data } = parsed.data;
  const initials = data.name
    ? data.name
        .split(" ")
        .map((w) => w[0])
        .join("")
        .slice(0, 2)
        .toUpperCase()
    : undefined;

  const updated = await prisma.provider.update({
    where: { id: providerId },
    data: { ...data, ...(initials ? { initials } : {}) },
    include: { services: true },
  });
  res.json(updated);
});

const kycSchema = z.object({
  providerId: z.string(),
  name: z.string().min(2),
  nic: z.string().min(10),
  vehiclePlate: z.string().optional(),
  nicFrontUrl: z.string().optional(),
  nicBackUrl: z.string().optional(),
  selfieUrl: z.string().optional(),
  policeDocUrl: z.string().optional(),
});

providersRouter.post("/me/kyc", async (req, res) => {
  const parsed = kycSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid KYC fields" });

  const nicCheck = validateNIC(parsed.data.nic);
  if (!nicCheck.valid) return res.status(400).json({ error: "Invalid Sri Lankan NIC format" });

  const initials = parsed.data.name
    .split(" ")
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  const updated = await prisma.provider.update({
    where: { id: parsed.data.providerId },
    data: {
      name: parsed.data.name.trim(),
      initials,
      nic: parsed.data.nic.trim().toUpperCase(),
      vehiclePlate: parsed.data.vehiclePlate?.trim().toUpperCase(),
      nicFrontUrl: parsed.data.nicFrontUrl,
      nicBackUrl: parsed.data.nicBackUrl,
      selfieUrl: parsed.data.selfieUrl,
      policeDocUrl: parsed.data.policeDocUrl,
      kycNotes: null,
      kycStatus: "PENDING_REVIEW",
    },
  });
  res.json({ ok: true, nicInfo: nicCheck, provider: updated });
});

const serviceSchema = z.object({
  providerId: z.string(),
  categoryId: z.string(),
  title: z.string().min(2),
  model: z.enum(["FIXED", "PER_UNIT", "HOURLY", "VISIT_QUOTE"]),
  price: z.number().int().positive(),
  baseFee: z.number().int().nonnegative().optional(),
  unitLabel: z.string().optional(),
  minHours: z.number().int().positive().optional(),
  nightSurchargePct: z.number().int().min(0).max(100).optional(),
});

providersRouter.post("/me/services", async (req, res) => {
  const parsed = serviceSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const svc = await prisma.service.create({ data: parsed.data });
  res.status(201).json(svc);
});

providersRouter.delete("/me/services/:id", async (req, res) => {
  await prisma.service.delete({ where: { id: req.params.id } });
  res.json({ ok: true });
});
