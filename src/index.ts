import "dotenv/config";
import http from "node:http";
import cors from "cors";
import express from "express";
import { Server as SocketServer } from "socket.io";
import { isPayHereConfigured } from "./lib/payhere.js";
import { prisma } from "./lib/prisma.js";
import { isSmsConfigured, sendNotifySms } from "./lib/sms.js";
import { haversineKm } from "./lib/validators.js";
import { adminRouter } from "./routes/admin.js";
import { authRouter } from "./routes/auth.js";
import { createJobsRouter } from "./routes/jobs.js";
import { createPaymentsRouter } from "./routes/payments.js";
import { providersRouter } from "./routes/providers.js";
import { walletRouter } from "./routes/wallet.js";

const app = express();
const server = http.createServer(app);
const allowedOrigins = (process.env.CORS_ORIGIN || "http://localhost:3000")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const io = new SocketServer(server, {
  cors: { origin: allowedOrigins, methods: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
});

app.use(cors({ origin: allowedOrigins }));
app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ extended: true }));

app.get("/", (_req, res) => {
  res.json({ ok: true, service: "lankahelp-backend", health: "/health", providers: "/api/providers" });
});

app.get("/health", async (_req, res) => {
  const count = await prisma.provider.count();
  res.json({
    ok: true,
    service: "lankahelp-backend",
    mode: process.env.APP_MODE || "production",
    smsConfigured: isSmsConfigured(),
    payhereConfigured: isPayHereConfigured(),
    providers: count,
  });
});

app.use("/api/auth", authRouter);
app.use("/api/providers", providersRouter);
app.use("/api/jobs", createJobsRouter(io));
app.use("/api/payments", createPaymentsRouter(io));
app.use("/api/wallet", walletRouter);
app.use("/api/admin", adminRouter);

// Real-time WebSocket channels for live GPS & dispatch
const arrivalStreak = new Map<string, number>();

io.on("connection", (socket) => {
  socket.on("join:job", (jobId: string) => socket.join(`job:${jobId}`));
  socket.on("join:provider", (providerId: string) => socket.join(`provider:${providerId}`));

  socket.on("gps:update", async (payload: { jobId: string; lat: number; lng: number }) => {
    if (!payload?.jobId || typeof payload.lat !== "number" || typeof payload.lng !== "number") return;
    const job = await prisma.job
      .update({
        where: { id: payload.jobId },
        data: { providerLat: payload.lat, providerLng: payload.lng },
        select: { id: true, status: true, customerLat: true, customerLng: true },
      })
      .catch(() => null);

    io.to(`job:${payload.jobId}`).emit("gps:location", {
      jobId: payload.jobId,
      lat: payload.lat,
      lng: payload.lng,
      at: Date.now(),
    });

    if (!job || job.status !== "EN_ROUTE") {
      arrivalStreak.delete(payload.jobId);
      return;
    }

    // Auto-arrival geofence: 2 consecutive GPS pings within 100m (0.1 km)
    const distKm = haversineKm(payload.lat, payload.lng, job.customerLat, job.customerLng);
    if (distKm <= 0.1) {
      const streak = (arrivalStreak.get(job.id) ?? 0) + 1;
      if (streak >= 2) {
        arrivalStreak.delete(job.id);
        const arrivedJob = await prisma.job
          .update({
            where: { id: job.id },
            data: { status: "ARRIVED" },
            include: { provider: true, service: true, quoteItems: true },
          })
          .catch(() => null);
        if (arrivedJob) {
          io.to(`job:${job.id}`).emit("job:status", arrivedJob);
          if (isSmsConfigured()) {
            sendNotifySms(
              arrivedJob.customerPhone,
              `LankaHelp: Your provider has arrived! Share Arrival PIN ${arrivedJob.arrivalPin} when they are at your door.`
            ).catch(() => {});
          }
        }
      } else {
        arrivalStreak.set(job.id, streak);
      }
    } else {
      arrivalStreak.delete(job.id);
    }
  });
});

const port = Number(process.env.PORT || 4000);
server.listen(port, () => {
  console.log(`LankaHelp backend running on http://localhost:${port}`);
});
