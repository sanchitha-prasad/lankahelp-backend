import "dotenv/config";
import http from "node:http";
import cors from "cors";
import express from "express";
import { Server as SocketServer } from "socket.io";
import { isPayHereConfigured } from "./lib/payhere.js";
import { prisma } from "./lib/prisma.js";
import { isSmsConfigured } from "./lib/sms.js";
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
io.on("connection", (socket) => {
  socket.on("join:job", (jobId: string) => socket.join(`job:${jobId}`));
  socket.on("join:provider", (providerId: string) => socket.join(`provider:${providerId}`));

  socket.on("gps:update", async (payload: { jobId: string; lat: number; lng: number }) => {
    if (!payload?.jobId) return;
    await prisma.job
      .update({
        where: { id: payload.jobId },
        data: { providerLat: payload.lat, providerLng: payload.lng },
      })
      .catch(() => {});
    io.to(`job:${payload.jobId}`).emit("gps:location", {
      jobId: payload.jobId,
      lat: payload.lat,
      lng: payload.lng,
      at: Date.now(),
    });
  });
});

const port = Number(process.env.PORT || 4000);
server.listen(port, () => {
  console.log(`LankaHelp backend running on http://localhost:${port}`);
});
