import "dotenv/config";
import helmet from "helmet";
// @ts-ignore - Express types issue with ESNext modules
import express from "express";
import crypto from "crypto";
import path from "path";
import cookieParser from "cookie-parser";
import cors, { type CorsOptions } from "cors";
import { type Request, type Response, type NextFunction } from "express";
import { logger, correlationMiddleware, requestLoggingMiddleware, errorLoggingMiddleware } from "./utils/logger";
import { requestAccessFileLogMiddleware } from "./utils/requestAccessFileLog";
import Allversion from "./Router/index";
import mediaRouter from "./Router/media";
import { handleChargilySponsorWebhook } from "./Router/sponsor";
import { generalRateLimiter } from "./middleware/rateLimit.middleware";
import { authenticateToken, requireAdmin } from "./middleware/auth.middleware";
import { safeUploadsStatic, IMAGE_EXTS } from "./middleware/safeStatic.middleware";
import { isRedisEnabled } from "./config/redis";

/** Mutable runtime info shared with index.ts (set once Redis adapter is ready). */
export const runtimeState = { redisAdapterConfigured: false };

export function buildAllowedOrigins(): string[] {
  const defaults = [
    "https://carsure-dz.vercel.app",
    "https://carsure.dz",
    "https://www.carsure.dz",
  ];
  const devDefaults =
    process.env.NODE_ENV === "production"
      ? []
      : ["http://localhost:3000", "http://localhost:5173", "http://127.0.0.1:3000", "http://127.0.0.1:5173"];
  const fromEnv = (process.env.CORS_ORIGINS || "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);
  const front = (process.env.FRONTEND_URL || process.env.URLFRONT || "")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .replace(/\/$/, "");
  const extra = front ? [front] : [];
  return [...new Set([...defaults, ...devDefaults, ...fromEnv, ...extra])];
}

export const allowedOrigins = buildAllowedOrigins();

const app = express();

// Behind one reverse proxy (cPanel/LiteSpeed, Render, nginx): needed for correct req.ip.
app.set("trust proxy", 1);
app.disable("x-powered-by");

const corsOptions: CorsOptions = {
  origin(origin, callback) {
    // Mobile apps / server-to-server calls send no Origin header.
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(null, false); // no CORS headers → browser blocks; no stack trace
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
};
app.use(cors(corsOptions));
app.options("*", cors(corsOptions));

// Uploaded files (C4): whitelisted extensions only, nosniff + sandbox CSP.
const uploadsRoot = path.resolve(process.cwd(), "uploads");
app.use("/uploads/images", safeUploadsStatic(path.join(uploadsRoot, "images"), IMAGE_EXTS));
app.use("/uploads/_cache", safeUploadsStatic(path.join(uploadsRoot, "_cache"), [".webp"]));
app.use("/uploads/pdf", safeUploadsStatic(path.join(uploadsRoot, "pdf"), [".pdf"]));
app.use("/uploads/video", safeUploadsStatic(path.join(uploadsRoot, "video"), [".mp4", ".webm"]));
app.use("/uploads/users_images", safeUploadsStatic(path.join(uploadsRoot, "users_images"), IMAGE_EXTS));
app.use("/uploads/rdv_images", safeUploadsStatic(path.join(uploadsRoot, "rdv_images"), IMAGE_EXTS));
app.use("/uploads/rdv_pdf", safeUploadsStatic(path.join(uploadsRoot, "rdv_pdf"), [".pdf"]));
app.use("/uploads", (_req: Request, res: Response) => {
  res.status(404).end();
});

// Chargily webhook — MUST be registered before express.json() (HMAC needs raw body)
app.post(
  "/api/sponsor/webhook/chargily",
  express.raw({ type: "application/json", limit: "1mb" }),
  (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { rawBody?: Buffer }).rawBody = req.body as Buffer;
    next();
  },
  handleChargilySponsorWebhook
);

// Defence in depth: outside development, 5xx JSON bodies never carry internal error text.
const exposeInternalErrors = process.env.NODE_ENV === "development";
app.use((_req: Request, res: Response, next: NextFunction) => {
  if (exposeInternalErrors) return next();
  const json = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (res.statusCode >= 500 && body && typeof body === "object" && !Array.isArray(body)) {
      const { error: _e, details: _d, stack: _s, ...safe } = body as Record<string, unknown>;
      return json(safe);
    }
    return json(body);
  }) as Response["json"];
  next();
});

// H4: small bodies only — file uploads go through multer with their own limits.
const BODY_LIMIT = process.env.JSON_BODY_LIMIT || "1mb";
app.use(express.json({ limit: BODY_LIMIT }));
app.use(express.urlencoded({ extended: true, limit: BODY_LIMIT, parameterLimit: 200 }));
app.use(cookieParser());

app.use((_req: Request, res: Response, next: NextFunction) => {
  res.locals.cspNonce = crypto.randomBytes(16).toString("base64");
  next();
});

// Structured logging middleware
app.use(correlationMiddleware);
app.use(requestAccessFileLogMiddleware);
app.use(requestLoggingMiddleware);

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'",
          "'strict-dynamic'",
          (_req, res) => `'nonce-${(res as Response & { locals: any }).locals.cspNonce}'`,
          "https:",
        ],
        styleSrc: ["'self'", "'unsafe-inline'", "https:"],
        imgSrc: ["'self'", "data:", "https:"],
        connectSrc: process.env.NODE_ENV !== "production" ? ["'self'", "http:", "https:"] : ["'self'", "https:"],
        fontSrc: ["'self'", "https:", "data:"],
        objectSrc: ["'none'"],
        mediaSrc: ["'self'"],
        frameSrc: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: { policy: "same-origin" },
    crossOriginResourcePolicy: { policy: "same-origin" },
    dnsPrefetchControl: true,
    frameguard: { action: "deny" },
    hidePoweredBy: true,
    hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
    ieNoOpen: true,
    noSniff: true,
    originAgentCluster: true,
    permittedCrossDomainPolicies: false,
    referrerPolicy: { policy: "no-referrer" },
    xssFilter: true,
  })
);

// Image resize (before rate limiter — car details loads many photos at once)
app.use("/api/media", mediaRouter);

// General rate limiting (API JSON routes only; images/uploads excluded in skip)
app.use(generalRateLimiter);

app.use("/api", Allversion);

// Health: GET /api/health (liveness) and /api/health/ready (readiness) live in Router/index.ts.

// Cache warm-up (H5: administrators only)
app.post("/api/cache/warmup", authenticateToken, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const { CachingService } = await import("./services/cachingService");
    await CachingService.warmUpCaches();
    logger.info({ msg: "Cache warm-up requested via API" });
    res.status(200).json({ ok: true, message: "Cache warm-up completed", timestamp: new Date().toISOString() });
  } catch (error) {
    logger.error({ error, msg: "Cache warm-up failed" });
    res.status(500).json({ ok: false, message: "Cache warm-up failed" });
  }
});

// Prometheus metrics: only with METRICS_TOKEN (scraper sends "Authorization: Bearer <token>").
app.get("/metrics", async (req: Request, res: Response) => {
  const expected = process.env.METRICS_TOKEN;
  const given = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const ok =
    !!expected &&
    given.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  if (!ok) return res.status(404).end();
  try {
    const { MetricsService } = await import("./services/metricsService");
    const metrics = await MetricsService.exportPrometheusMetrics();
    res.set("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    res.status(200).send(metrics);
  } catch (error) {
    logger.error({ error, msg: "Error generating Prometheus metrics" });
    res.status(500).send("# Error generating metrics\n");
  }
});

// Application metrics (H5: administrators only)
app.get("/api/metrics", authenticateToken, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const { MetricsService } = await import("./services/metricsService");
    const metrics = await MetricsService.collectMetrics();
    res.status(200).json({ ok: true, metrics, timestamp: new Date().toISOString() });
  } catch (error) {
    logger.error({ error, msg: "Error collecting application metrics" });
    res.status(500).json({ ok: false, message: "Error collecting metrics" });
  }
});

// Metrics summary for admin dashboard (H5: real admin auth, not just a header)
app.get("/api/admin/metrics-summary", authenticateToken, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const { MetricsService } = await import("./services/metricsService");
    const summary = await MetricsService.getMetricsSummary();
    res.status(200).json({ ok: true, ...summary, timestamp: new Date().toISOString() });
  } catch (error) {
    logger.error({ error, msg: "Error getting metrics summary" });
    res.status(500).json({ ok: false, message: "Error getting metrics summary" });
  }
});

// Unknown API route → JSON 404
app.use("/api", (_req: Request, res: Response) => {
  res.status(404).json({ ok: false, message: "Route introuvable" });
});

// Error logging middleware (before Sentry/final handler)
app.use(errorLoggingMiddleware);

/** Sentry's error handler is attached by index.ts; this is the final JSON error handler. */
export function attachFinalErrorHandler(): void {
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    const status = Number(err?.status || err?.statusCode) || 500;
    const clientError = status >= 400 && status < 500;
    let message = clientError && err?.message ? String(err.message) : "Erreur serveur";
    if (err?.type === "entity.too.large") message = "Requête trop volumineuse.";
    if (err?.type === "entity.parse.failed") message = "JSON invalide.";
    res.status(status).json({ ok: false, message });
  });
}

export default app;
