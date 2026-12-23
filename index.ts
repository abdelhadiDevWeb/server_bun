// Initialize Sentry early (no top-level await — required for cPanel/LiteSpeed require() of dist/index.js)
import "dotenv/config";
import { initializeSentryAsync, Sentry } from "./config/sentry";
const sentryReady = initializeSentryAsync();

import http from "http";
import { createAdapter } from "@socket.io/redis-adapter";
import { logger } from "./utils/logger";
import { getAccessLogPathForDiagnostics } from "./utils/requestAccessFileLog";
import { connectDatabase, disconnectDatabase } from "./Database/Mongoose";
import { AppConfig, ValidatAppConfig } from "./config/app.config";
import { connectRedis, redisPubClient, redisSubClient, disconnectRedis, isRedisEnabled } from "./config/redis";
import { EventCoalescingManager } from "./utils/messageIdempotency";
import app, { allowedOrigins, attachFinalErrorHandler, runtimeState } from "./app";
import { createSocketServer } from "./socket";
import { installConsoleBridge } from "./utils/consoleBridge";

// Legacy console.* calls → pino (levels + redaction). Opt out with CONSOLE_BRIDGE=off.
installConsoleBridge();

const server = http.createServer(app);

// Socket.IO with handshake authentication and server-assigned rooms (see socket.ts)
const io = createSocketServer(server, allowedOrigins);

// Routes emit through the global io instance.
(global as any).io = io;

async function startServer() {
  await sentryReady;
  // Sentry error handler must be after all routes but before the final JSON handler
  Sentry?.setupExpressErrorHandler?.(app);
  attachFinalErrorHandler();

  ValidatAppConfig(async () => {
    try {
      await connectDatabase();

      if (isRedisEnabled()) {
        try {
          await connectRedis();
          if (redisPubClient.isOpen && redisSubClient.isOpen) {
            io.adapter(createAdapter(redisPubClient, redisSubClient));
            runtimeState.redisAdapterConfigured = true;
            logger.info({ msg: "Socket.IO Redis adapter configured for horizontal scaling" });
          }
        } catch (redisError) {
          logger.warn({ error: redisError, msg: "Redis connection failed, continuing without Redis features" });
        }
      } else {
        logger.info({ msg: "Redis disabled via REDIS_ENABLED=false — in-memory Socket.IO, no cache layer" });
      }

      const host = process.env.HOST || "0.0.0.0";
      server.listen(AppConfig.PORT, host, () => {
        const accessLog = getAccessLogPathForDiagnostics();
        logger.info({
          port: AppConfig.PORT,
          host,
          redisAdapter: runtimeState.redisAdapterConfigured,
          requestAccessLog: accessLog.enabled ? accessLog.file : "disabled",
          msg: "Server started successfully",
        });
      });
    } catch (err: unknown) {
      logger.fatal({ error: err, msg: "Failed to start server" });
      if (err instanceof Error) throw err;
      throw new Error("Unknown error occurred");
    }
  });
}

startServer().catch((err: unknown) => {
  logger.fatal({ error: err, msg: "Failed to start server" });
  process.exit(1);
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ msg: `${signal} received, starting graceful shutdown` });
  const force = setTimeout(() => {
    logger.error({ msg: "Forced shutdown after 10 seconds" });
    process.exit(1);
  }, 10_000);
  force.unref();
  try {
    EventCoalescingManager.flushAll(io);
    io.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await disconnectRedis();
    await disconnectDatabase();
    logger.info({ msg: "Server closed gracefully" });
    process.exit(0);
  } catch (error) {
    logger.error({ error, msg: "Error during graceful shutdown" });
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
