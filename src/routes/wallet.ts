import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";

export const walletRouter = Router();

walletRouter.get("/:providerId", async (req, res) => {
  const provider = await prisma.provider.findUnique({
    where: { id: req.params.providerId },
    include: { txns: { orderBy: { createdAt: "desc" }, take: 50 } },
  });
  if (!provider) return res.status(404).json({ error: "Provider not found" });

  const cashCollected = provider.txns
    .filter((t) => t.kind === "CASH_EARNING")
    .reduce((sum, t) => sum + t.amount, 0);

  res.json({
    available: provider.walletAvailable,
    pending: provider.walletPending,
    credit: provider.walletCredit,
    cashCollected,
    txns: provider.txns,
  });
});

walletRouter.post("/:providerId/withdraw", async (req, res) => {
  const schema = z.object({ amount: z.number().int().positive() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid withdrawal amount" });

  const provider = await prisma.provider.findUnique({ where: { id: req.params.providerId } });
  if (!provider) return res.status(404).json({ error: "Provider not found" });
  if (parsed.data.amount > provider.walletAvailable) {
    return res.status(400).json({ error: "Insufficient available balance" });
  }
  if (!provider.bankName?.trim() || !provider.bankAccountNo?.trim()) {
    return res.status(400).json({ error: "Please add your Sri Lankan bank account in Profile first." });
  }

  const [updated, payout] = await prisma.$transaction([
    prisma.provider.update({
      where: { id: provider.id },
      data: { walletAvailable: { decrement: parsed.data.amount } },
    }),
    prisma.payoutRequest.create({
      data: {
        providerId: provider.id,
        amount: parsed.data.amount,
        bankName: provider.bankName.trim(),
        bankAccountNo: provider.bankAccountNo.trim(),
        bankHolder: provider.bankHolder?.trim() || provider.name || "Provider",
        status: "PENDING",
      },
    }),
    prisma.walletTxn.create({
      data: {
        providerId: provider.id,
        label: `CEFT withdrawal requested (${provider.bankName})`,
        amount: -parsed.data.amount,
        kind: "WITHDRAWAL",
      },
    }),
  ]);

  res.json({ ok: true, available: updated.walletAvailable, payout });
});

walletRouter.post("/:providerId/topup", async (req, res) => {
  const schema = z.object({ amount: z.number().int().min(500) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Minimum top-up is LKR 500" });

  const [updated] = await prisma.$transaction([
    prisma.provider.update({
      where: { id: req.params.providerId },
      data: { walletCredit: { increment: parsed.data.amount } },
    }),
    prisma.walletTxn.create({
      data: {
        providerId: req.params.providerId,
        label: "Credit wallet top-up",
        amount: parsed.data.amount,
        kind: "TOPUP",
      },
    }),
  ]);

  res.json({ ok: true, credit: updated.walletCredit });
});
