import { Router } from "express";
import type { Server as SocketServer } from "socket.io";
import { z } from "zod";
import {
  generatePayHereHash,
  getPayHereCheckoutUrl,
  isPayHereConfigured,
  verifyPayHereNotify,
} from "../lib/payhere.js";
import { prisma } from "../lib/prisma.js";
import { randomCode } from "../lib/validators.js";

export function createPaymentsRouter(io: SocketServer) {
  const router = Router();

  const checkoutSchema = z.object({
    kind: z.enum(["JOB", "BOOKING_FEE", "TOPUP"]),
    jobId: z.string().optional(),
    providerId: z.string().optional(),
    amount: z.number().int().positive(),
    itemTitle: z.string().min(1),
    customerName: z.string().default("LankaHelp User"),
    customerPhone: z.string().default("0770000000"),
    customerEmail: z.string().email().default("user@lankahelp.lk"),
    city: z.string().default("Colombo"),
  });

  /**
   * Step 1: Create a PENDING Payment row and return signed PayHere Checkout form fields.
   */
  router.post("/checkout", async (req, res) => {
    const parsed = checkoutSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

    const { kind, jobId, providerId, amount, itemTitle, customerName, customerPhone, customerEmail, city } =
      parsed.data;

    const orderId = `LH-${randomCode()}-${Date.now().toString().slice(-4)}`;
    const payment = await prisma.payment.create({
      data: { orderId, kind, jobId, providerId, amount, currency: "LKR", status: "PENDING" },
    });

    if (!isPayHereConfigured()) {
      return res.json({
        configured: false,
        orderId: payment.orderId,
        message: "PayHere Merchant ID & Secret not configured in backend .env",
      });
    }

    const backendUrl = process.env.PUBLIC_BACKEND_URL || "http://localhost:4000";
    const frontendUrl = process.env.PUBLIC_FRONTEND_URL || "http://localhost:3000";
    const [firstName, ...rest] = customerName.trim().split(" ");
    const lastName = rest.join(" ") || "Customer";

    const returnUrl =
      kind === "TOPUP"
        ? `${frontendUrl}/provider/wallet?topup=success&order=${orderId}`
        : `${frontendUrl}/job/${jobId}?paid=1&order=${orderId}`;
    const cancelUrl =
      kind === "TOPUP" ? `${frontendUrl}/provider/wallet?topup=cancelled` : `${frontendUrl}/checkout?cancelled=1`;

    const hash = generatePayHereHash(orderId, amount, "LKR");

    res.json({
      configured: true,
      orderId,
      checkoutUrl: getPayHereCheckoutUrl(),
      fields: {
        merchant_id: process.env.PAYHERE_MERCHANT_ID!.trim(),
        return_url: returnUrl,
        cancel_url: cancelUrl,
        notify_url: `${backendUrl}/api/payments/notify`,
        order_id: orderId,
        items: itemTitle,
        currency: "LKR",
        amount: amount.toFixed(2),
        first_name: firstName || "LankaHelp",
        last_name: lastName,
        email: customerEmail,
        phone: customerPhone,
        address: city,
        city,
        country: "Sri Lanka",
        hash,
      },
    });
  });

  /**
   * Step 2: PayHere server-to-server webhook (notify_url).
   * PayHere sends application/x-www-form-urlencoded with status_code=2 on success.
   */
  router.post("/notify", async (req, res) => {
    const body = req.body as Record<string, string | undefined>;
    const valid = verifyPayHereNotify({
      merchant_id: body.merchant_id,
      order_id: body.order_id,
      payhere_amount: body.payhere_amount,
      payhere_currency: body.payhere_currency,
      status_code: body.status_code,
      md5sig: body.md5sig,
    });

    if (!valid) {
      return res.status(400).send("Invalid signature");
    }

    const orderId = body.order_id!;
    const payment = await prisma.payment.findUnique({ where: { orderId } });
    if (!payment) return res.status(404).send("Order not found");
    if (payment.status === "PAID") return res.status(200).send("Already processed");

    if (body.status_code === "2") {
      await settlePayment(payment.id, body.payment_id || "PH-VERIFIED", io);
    } else if (body.status_code === "-1" || body.status_code === "-2" || body.status_code === "-3") {
      await prisma.payment.update({ where: { id: payment.id }, data: { status: "FAILED" } });
    }

    res.status(200).send("OK");
  });

  router.get("/status/:orderId", async (req, res) => {
    const payment = await prisma.payment.findUnique({ where: { orderId: req.params.orderId } });
    if (!payment) return res.status(404).json({ error: "Payment not found" });
    res.json(payment);
  });

  /**
   * Sandbox-only return confirmation for localhost testing (where PayHere cloud cannot reach http://localhost:4000/api/payments/notify).
   * Disabled automatically when PAYHERE_SANDBOX="false" (Live Mode).
   */
  router.post("/sandbox-confirm/:orderId", async (req, res) => {
    if (process.env.PAYHERE_SANDBOX === "false") {
      return res.status(403).json({ error: "Disabled in Live Mode — webhook notify_url is required." });
    }
    const payment = await prisma.payment.findUnique({ where: { orderId: req.params.orderId } });
    if (!payment) return res.status(404).json({ error: "Payment not found" });
    if (payment.status === "PAID") return res.json({ ok: true, payment });

    await settlePayment(payment.id, "SANDBOX-RETURN", io);
    const updated = await prisma.payment.findUnique({ where: { id: payment.id } });
    res.json({ ok: true, payment: updated });
  });

  return router;
}

async function settlePayment(paymentId: string, payherePaymentId: string, io: SocketServer) {
  // Atomic claim: only ONE concurrent request can transition PENDING -> PAID
  const claimed = await prisma.payment.updateMany({
    where: { id: paymentId, status: "PENDING" },
    data: { status: "PAID", payherePaymentId },
  });
  if (claimed.count === 0) return;

  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment) return;

  if (payment.kind === "TOPUP" && payment.providerId) {
    await prisma.$transaction([
      prisma.provider.update({
        where: { id: payment.providerId },
        data: { walletCredit: { increment: payment.amount } },
      }),
      prisma.walletTxn.create({
        data: {
          providerId: payment.providerId,
          label: `Credit wallet top-up (PayHere #${payherePaymentId})`,
          amount: payment.amount,
          kind: "TOPUP",
        },
      }),
    ]);
  } else if ((payment.kind === "JOB" || payment.kind === "BOOKING_FEE") && payment.jobId) {
    const job = await prisma.job.update({
      where: { id: payment.jobId },
      data: { paymentStatus: "PAID" },
      include: { provider: true, service: true, quoteItems: true },
    });
    io.to(`job:${job.id}`).emit("job:status", job);
  }
}
