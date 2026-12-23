import type http from "http";
import { Server as SocketIOServer, type Socket } from "socket.io";
import { AuthError, bearerFrom, verifyAccessToken, type AuthPrincipal } from "./services/authTokens";
import { logger } from "./utils/logger";

/**
 * Socket.IO with handshake authentication (C2).
 *
 * - The token is read from `handshake.auth.token` (or an Authorization header).
 * - No token → anonymous socket: it can connect but joins no private room.
 * - Invalid / expired / revoked token → connection refused ("unauthorized").
 * - Rooms are assigned by the server from the verified identity:
 *     user      → user_<id>
 *     workshop  → workshop_<id>
 *     admin     → user_<id>, admin_<id>, admins
 * - Legacy client events (join_user, join_workshop, join_admin, leave_*) are still
 *   accepted, but only for the caller's own id; anything else is ignored.
 */

type SocketData = { principal?: AuthPrincipal };

const JOIN_LIMIT_PER_MINUTE = 60;

export function roomsFor(p: AuthPrincipal): string[] {
  if (p.type === "workshop") return [`workshop_${p.id}`];
  const rooms = [`user_${p.id}`];
  if (p.role === "admin") rooms.push(`admin_${p.id}`, "admins");
  return rooms;
}

export function createSocketServer(server: http.Server, allowedOrigins: string[]): SocketIOServer {
  const io = new SocketIOServer(server, {
    cors: { origin: allowedOrigins, credentials: true, methods: ["GET", "POST"] },
    transports: ["websocket", "polling"],
    allowEIO3: true,
    maxHttpBufferSize: 64 * 1024, // clients only send small control events
    pingTimeout: 20_000,
  });

  io.use(async (socket, next) => {
    const raw =
      (typeof socket.handshake.auth?.token === "string" && socket.handshake.auth.token) ||
      bearerFrom(socket.handshake.headers?.authorization);
    const token = typeof raw === "string" ? raw.replace(/^Bearer\s+/i, "").trim() : "";
    if (!token) return next(); // anonymous
    try {
      (socket.data as SocketData).principal = await verifyAccessToken(token);
      next();
    } catch (err) {
      const e = new Error("unauthorized") as Error & { data?: unknown };
      e.data = { code: err instanceof AuthError ? err.code : "auth_error" };
      next(e);
    }
  });

  io.on("connection", (socket: Socket) => {
    const principal = (socket.data as SocketData).principal;
    if (principal) {
      for (const room of roomsFor(principal)) socket.join(room);
    }

    let joinCount = 0;
    const resetTimer = setInterval(() => (joinCount = 0), 60_000);

    // Only allows (re)joining a room the server would assign anyway.
    const ownRoomGuard = (room: string, action: "join" | "leave") => {
      if (!principal) return;
      if (++joinCount > JOIN_LIMIT_PER_MINUTE) return;
      if (!roomsFor(principal).includes(room)) {
        logger.warn({ socketId: socket.id, room, msg: "Refused socket room request" });
        return;
      }
      if (action === "join") socket.join(room);
      else socket.leave(room);
    };

    socket.on("join_user", (id: unknown) => ownRoomGuard(`user_${String(id)}`, "join"));
    socket.on("leave_user", (id: unknown) => ownRoomGuard(`user_${String(id)}`, "leave"));
    socket.on("join_workshop", (id: unknown) => ownRoomGuard(`workshop_${String(id)}`, "join"));
    socket.on("leave_workshop", (id: unknown) => ownRoomGuard(`workshop_${String(id)}`, "leave"));
    socket.on("join_admin", (id: unknown) => {
      ownRoomGuard(`admin_${String(id)}`, "join");
      ownRoomGuard("admins", "join");
    });
    socket.on("leave_admin", (id: unknown) => {
      ownRoomGuard(`admin_${String(id)}`, "leave");
      ownRoomGuard("admins", "leave");
    });

    socket.on("disconnect", () => clearInterval(resetTimer));
  });

  return io;
}
