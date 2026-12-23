import { Router } from "express";
import type { Request, Response } from "express";
import authRouter from "./auth";
import carRouter from "./car";
import userImageRouter from "./userImage";
import userRouter from "./user";
import statsRouter from "./stats";
import workshopRouter from "./workshop";
import rdvWorkshopRouter from "./rdvWorkshop";
import notificationRouter from "./notification";
import sellerStatsRouter from "./sellerStats";
import workshopStatsRouter from "./workshopStats";
import adminRouter from "./admin";
import abonnementRouter from "./abonnement";
import chatRouter from "./chat";
import factureRouter from "./facture";
import rateRouter from "./rate";
import sponsorRouter from "./sponsor";
import geocodeRouter from "./geocode";
import { geocodeRateLimiter } from "../middleware/enhancedSecurity.middleware";

import mongoose from "mongoose";

const router = Router();

// Liveness: the process answers. Response kept as before for existing monitors.
router.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({ status: "ok", message: "Server is running" });
});

// Readiness: dependencies reachable. 503 when MongoDB (or enabled Redis) is down. No secrets.
router.get("/health/ready", async (_req: Request, res: Response) => {
  const dbUp = mongoose.connection.readyState === 1;
  let dbPing = false;
  if (dbUp) {
    try {
      await mongoose.connection.db!.admin().ping();
      dbPing = true;
    } catch {
      dbPing = false;
    }
  }
  const { isRedisEnabled, checkRedisHealth } = await import("../config/redis");
  const redisOn = isRedisEnabled();
  const redisOk = redisOn ? await checkRedisHealth() : null;
  const ready = dbPing && (redisOk !== false);
  res.status(ready ? 200 : 503).json({
    ok: ready,
    status: ready ? "ready" : "not_ready",
    services: { mongodb: dbPing, redisEnabled: redisOn, redis: redisOk },
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

router.use("/auth", authRouter);
router.use("/car", carRouter);
router.use("/user-image", userImageRouter);
router.use("/user", userRouter);
router.use("/stats", statsRouter);
router.use("/workshop", workshopRouter);
router.use("/rdv-workshop", rdvWorkshopRouter);
router.use("/notification", notificationRouter);
router.use("/seller-stats", sellerStatsRouter);
router.use("/workshop-stats", workshopStatsRouter);
router.use("/admin", adminRouter);
router.use("/abonnement", abonnementRouter);
router.use("/chat", chatRouter);
router.use("/facture", factureRouter);
router.use("/rate", rateRouter);
router.use("/sponsor", sponsorRouter);
router.use("/geocode", geocodeRateLimiter, geocodeRouter);
// media mounted in index.ts before rate limiter (avoids 429 on image resize)

export default router;

