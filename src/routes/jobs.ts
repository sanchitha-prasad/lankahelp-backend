import { Router } from "express";
import type { Server as SocketServer } from "socket.io";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { isSmsConfigured, sendNotifySms } from "../lib/sms.js";
import { haversineKm, randomCode, randomPin } from "../lib/validators.js";

const COMMISSION_RATE = 0.12;
const TRUST_FEE = 100;

export function createJobsRouter(io: SocketServer) {
  const router = Router();

  const createSchema = z.object({
    providerId: z.string(),
    serviceId: z.string(),
    customerPhone: z.string(),
    customerLat: z.number(),
    customerLng: z.number(),
    dropLat: z.number().optional(),
    dropLng: z.number().optional(),
    dropAddress: z.string().max(200).optional(),
    landmark: z.string().optional(),
    description: z.string().optional(),
    scheduledFor: z.string().max(120).optional(),
    quantity: z.number().int().min(1).default(1),
    paymentMethod: z.enum(["DIGITAL", "CASH_BOOKING_FEE", "CASH_NIC"]),
  });

  router.post("/", async (req, res) => {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

    const { providerId, serviceId, quantity } = parsed.data;
    const provider = await prisma.provider.findUnique({ where: { id: providerId }, include: { user: true } });
    const service = await prisma.service.findUnique({ where: { id: serviceId } });
    if (!provider || !service) return res.status(404).json({ error: "Provider or service not found" });

    // If provider has no cash-job credit left, block new cash bookings (online card jobs still allowed!)
    if ((parsed.data.paymentMethod === "CASH_BOOKING_FEE" || parsed.data.paymentMethod === "CASH_NIC") && provider.walletCredit <= 0) {
      return res.status(402).json({
        error: "This provider's cash-job credit is empty. Please choose Card / online payment or select another provider.",
      });
    }

    let basePrice = service.price;
    if (service.model === "PER_UNIT") basePrice = (service.baseFee ?? 0) + service.price * quantity;
    if (service.model === "HOURLY") basePrice = service.price * Math.max(quantity, service.minHours ?? 1);

    const hour = new Date().getHours();
    const isNight = hour >= 21 || hour < 6;
    const surcharge = isNight && service.nightSurchargePct ? Math.round((basePrice * service.nightSurchargePct) / 100) : 0;
    const totalPrice = basePrice + surcharge + TRUST_FEE;

    const job = await prisma.job.create({
      data: {
        id: randomCode(),
        trackToken: randomCode("T") + randomCode(),
        customerPhone: parsed.data.customerPhone,
        providerId,
        serviceId,
        categoryId: service.categoryId,
        quantity,
        description: parsed.data.description,
        landmark: parsed.data.landmark,
        scheduledFor: parsed.data.scheduledFor,
        customerLat: parsed.data.customerLat,
        customerLng: parsed.data.customerLng,
        dropLat: parsed.data.dropLat,
        dropLng: parsed.data.dropLng,
        dropAddress: parsed.data.dropAddress,
        providerLat: provider.baseLat,
        providerLng: provider.baseLng,
        status: "REQUESTED",
        arrivalPin: randomPin(),
        completionPin: randomPin(),
        basePrice,
        surcharge,
        trustFee: TRUST_FEE,
        totalPrice,
        paymentMethod: parsed.data.paymentMethod,
      },
      include: { provider: true, service: true, quoteItems: true },
    });

    io.to(`provider:${providerId}`).emit("job:new", job);

    // Send instant Notify.lk SMS alert to provider when configured
    if (isSmsConfigured() && provider.user?.phone) {
      const spot = parsed.data.landmark ? ` near ${parsed.data.landmark}` : "";
      const when = parsed.data.scheduledFor ? ` [${parsed.data.scheduledFor}]` : "";
      sendNotifySms(
        provider.user.phone,
        `LankaHelp: New job #${job.id} (${service.title})${when}${spot}. Open your Provider Dashboard to accept.`
      ).catch((e) => console.error("Job alert SMS error:", e));
    }

    res.status(201).json(job);
  });

  router.get("/provider/:providerId", async (req, res) => {
    const jobs = await prisma.job.findMany({
      where: { providerId: req.params.providerId },
      include: { provider: true, service: true, quoteItems: true },
      orderBy: { createdAt: "desc" },
      take: 30,
    });
    res.json({ jobs });
  });

  router.get("/:id", async (req, res) => {
    const job = await prisma.job.findUnique({
      where: { id: req.params.id },
      include: { provider: true, service: true, quoteItems: true },
    });
    if (!job) return res.status(404).json({ error: "Job not found" });
    res.json(job);
  });

  router.get("/track/:token", async (req, res) => {
    const job = await prisma.job.findUnique({
      where: { trackToken: req.params.token },
      include: { provider: true, service: true },
    });
    if (!job) return res.status(404).json({ error: "Tracking link not found" });
    // Public read-only view (omit PINs)
    const { arrivalPin: _a, completionPin: _c, ...safeJob } = job;
    res.json(safeJob);
  });

  const statusSchema = z.object({
    status: z.enum(["ACCEPTED", "EN_ROUTE", "ARRIVED", "IN_PROGRESS", "COMPLETED", "CANCELLED"]),
    pin: z.string().optional(),
    lat: z.number().optional(),
    lng: z.number().optional(),
  });

  router.patch("/:id/status", async (req, res) => {
    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid status" });

    const job = await prisma.job.findUnique({
      where: { id: req.params.id },
      include: { service: true, quoteItems: true },
    });
    if (!job) return res.status(404).json({ error: "Job not found" });

    const checkLat = parsed.data.lat ?? job.providerLat;
    const checkLng = parsed.data.lng ?? job.providerLng;

    // Geofence check: provider must be within 500m of customer pin to mark ARRIVED in live mode
    if (parsed.data.status === "ARRIVED" && process.env.APP_MODE !== "test") {
      const distKm = haversineKm(checkLat, checkLng, job.customerLat, job.customerLng);
      if (distKm > 0.5) {
        return res.status(403).json({
          error: `You are still ${distKm.toFixed(1)} km away from the customer. Move within 500m to mark Arrived.`,
        });
      }
    }

    if (parsed.data.status === "IN_PROGRESS" && parsed.data.pin !== job.arrivalPin) {
      return res.status(403).json({ error: "Incorrect 4-digit Arrival PIN" });
    }
    if (parsed.data.status === "COMPLETED" && parsed.data.pin !== job.completionPin) {
      return res.status(403).json({ error: "Incorrect 4-digit Completion PIN" });
    }

    const updated = await prisma.job.update({
      where: { id: job.id },
      data: {
        status: parsed.data.status,
        ...(parsed.data.lat !== undefined && parsed.data.lng !== undefined
          ? { providerLat: parsed.data.lat, providerLng: parsed.data.lng }
          : {}),
      },
      include: { provider: true, service: true, quoteItems: true },
    });

    if (parsed.data.status === "COMPLETED") {
      const quoteSum = job.quoteStatus === "APPROVED" ? job.quoteItems.reduce((a, i) => a + i.amount, 0) : 0;
      const earning = job.basePrice + job.surcharge + quoteSum;
      const commission = Math.round(earning * COMMISSION_RATE);

      if (job.paymentMethod === "DIGITAL") {
        await prisma.$transaction([
          prisma.provider.update({
            where: { id: job.providerId },
            data: { walletAvailable: { increment: earning - commission }, jobsDone: { increment: 1 } },
          }),
          prisma.walletTxn.createMany({
            data: [
              { providerId: job.providerId, jobId: job.id, label: `Job #${job.id} – ${job.service.title}`, amount: earning, kind: "EARNING" },
              { providerId: job.providerId, jobId: job.id, label: `Platform commission (12%)`, amount: -commission, kind: "COMMISSION" },
            ],
          }),
        ]);
      } else {
        // Cash job: on CASH_NIC the customer paid trustFee in cash too, so deduct trustFee + commission from credit wallet
        const extraTrustFee = job.paymentMethod === "CASH_NIC" ? job.trustFee : 0;
        const totalCreditDeduction = commission + extraTrustFee;
        const cashTxns = [
          {
            providerId: job.providerId,
            jobId: job.id,
            label: `Cash collected – Job #${job.id} (${job.service.title})`,
            amount: earning + extraTrustFee,
            kind: "CASH_EARNING",
          },
          {
            providerId: job.providerId,
            jobId: job.id,
            label: `Cash job #${job.id} – platform fee (12%)`,
            amount: -commission,
            kind: "FEE",
          },
          ...(extraTrustFee > 0
            ? [
                {
                  providerId: job.providerId,
                  jobId: job.id,
                  label: `Cash job #${job.id} – trust & safety fee`,
                  amount: -extraTrustFee,
                  kind: "FEE",
                },
              ]
            : []),
        ];

        await prisma.$transaction([
          prisma.provider.update({
            where: { id: job.providerId },
            data: { walletCredit: { decrement: totalCreditDeduction }, jobsDone: { increment: 1 } },
          }),
          prisma.walletTxn.createMany({ data: cashTxns }),
        ]);
      }
    }

    io.to(`job:${job.id}`).emit("job:status", updated);
    res.json(updated);
  });

  router.post("/:id/quote", async (req, res) => {
    const schema = z.object({ items: z.array(z.object({ label: z.string().min(1), amount: z.number().int().positive() })).min(1) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid quote items" });

    await prisma.quoteItem.deleteMany({ where: { jobId: req.params.id } });
    const updated = await prisma.job.update({
      where: { id: req.params.id },
      data: {
        quoteStatus: "PENDING",
        quoteItems: { create: parsed.data.items },
      },
      include: { quoteItems: true },
    });
    io.to(`job:${req.params.id}`).emit("job:quote", updated);
    res.json(updated);
  });

  router.patch("/:id/quote", async (req, res) => {
    const schema = z.object({ decision: z.enum(["APPROVED", "DECLINED"]) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid decision" });

    const updated = await prisma.job.update({
      where: { id: req.params.id },
      data: { quoteStatus: parsed.data.decision },
      include: { quoteItems: true },
    });
    io.to(`job:${req.params.id}`).emit("job:quote", updated);
    res.json(updated);
  });

  router.post("/:id/rating", async (req, res) => {
    const schema = z.object({ rating: z.number().int().min(1).max(5) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Rating must be 1–5" });

    const updated = await prisma.job.update({
      where: { id: req.params.id },
      data: { rating: parsed.data.rating },
    });
    res.json(updated);
  });

  router.post("/:id/sos", async (req, res) => {
    const schema = z.object({
      actorRole: z.enum(["CUSTOMER", "PROVIDER"]),
      lat: z.number(),
      lng: z.number(),
      note: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid SOS payload" });

    const evt = await prisma.safetyEvent.create({
      data: { jobId: req.params.id, kind: "SOS", ...parsed.data },
    });
    io.emit("safety:sos", evt);
    res.status(201).json({ ok: true, event: evt });
  });

  return router;
}
