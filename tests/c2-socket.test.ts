import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import jwt from "jsonwebtoken";
import { io as ioClient, type Socket } from "socket.io-client";
import { setupTestEnv, teardownTestEnv, createUser, createWorkshop, tokenFor, TEST_JWT_SECRET } from "./helpers";

let server: http.Server;
let io: any;
let url = "";
const sockets: Socket[] = [];

beforeAll(async () => {
  const app = await setupTestEnv();
  const { createSocketServer } = await import("../socket");
  server = http.createServer(app);
  io = createSocketServer(server, ["http://localhost:3000"]);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  sockets.forEach((s) => s.close());
  io?.close();
  await new Promise((r) => server.close(() => r(null)));
  await teardownTestEnv();
});

function connect(token?: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = ioClient(url, { transports: ["websocket"], auth: token ? { token } : {}, reconnection: false });
    sockets.push(s);
    s.on("connect", () => resolve(s));
    s.on("connect_error", (e) => reject(e));
  });
}

/** Resolves true if `event` arrives within `ms`, false otherwise. */
function receives(s: Socket, event: string, ms = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    s.once(event, () => {
      clearTimeout(t);
      resolve(true);
    });
  });
}

const settle = () => new Promise((r) => setTimeout(r, 150));

describe("C2 — Socket.IO authentication and room isolation", () => {
  it("anonymous socket connects but cannot join another user's room", async () => {
    const victim = await createUser();
    const anon = await connect();
    anon.emit("join_user", victim._id.toString());
    anon.emit("join_admin", "anything");
    await settle();
    const got = receives(anon, "new_message");
    const gotAdmin = receives(anon, "admin_notifications_updated");
    io.to(`user_${victim._id}`).emit("new_message", { secret: true });
    io.to("admins").emit("admin_notifications_updated", {});
    expect(await got).toBe(false);
    expect(await gotAdmin).toBe(false);
  });

  it("rejects invalid, forged and expired tokens at handshake", async () => {
    await expect(connect("not-a-jwt")).rejects.toThrow(/unauthorized/);
    const forged = jwt.sign({ id: "507f1f77bcf86cd799439011", type: "user", role: "admin" }, "wrong-secret");
    await expect(connect(forged)).rejects.toThrow(/unauthorized/);
    const user = await createUser();
    const expired = jwt.sign({ id: user._id.toString(), type: "user", tv: 0 }, TEST_JWT_SECRET, { expiresIn: -10 });
    await expect(connect(expired)).rejects.toThrow(/unauthorized/);
  });

  it("authenticated user receives own events only, even if asking to join another room", async () => {
    const alice = await createUser();
    const bob = await createUser();
    const { token } = await tokenFor(alice);
    const s = await connect(token);
    s.emit("join_user", bob._id.toString()); // must be ignored
    await settle();

    const own = receives(s, "new_message");
    io.to(`user_${alice._id}`).emit("new_message", { to: "alice" });
    expect(await own).toBe(true);

    const foreign = receives(s, "new_message");
    io.to(`user_${bob._id}`).emit("new_message", { to: "bob" });
    expect(await foreign).toBe(false);
  });

  it("non-admin cannot join the admins room; admin is placed there by the server", async () => {
    const seller = await createUser();
    const admin = await createUser({ role: "admin" });
    const sellerSocket = await connect((await tokenFor(seller)).token);
    const adminSocket = await connect((await tokenFor(admin)).token);
    sellerSocket.emit("join_admin", seller._id.toString());
    await settle();

    const sellerGot = receives(sellerSocket, "admin_notifications_updated");
    const adminGot = receives(adminSocket, "admin_notifications_updated");
    io.to("admins").emit("admin_notifications_updated", {});
    expect(await adminGot).toBe(true);
    expect(await sellerGot).toBe(false);
  });

  it("a token whose role claim says admin does not grant admin rooms (role comes from DB)", async () => {
    const seller = await createUser();
    const forgedRole = jwt.sign(
      { id: seller._id.toString(), email: seller.email, type: "user", role: "admin", tv: 0 },
      TEST_JWT_SECRET
    );
    const s = await connect(forgedRole);
    await settle();
    const got = receives(s, "admin_notifications_updated");
    io.to("admins").emit("admin_notifications_updated", {});
    expect(await got).toBe(false);
  });

  it("workshop is placed in its own workshop room only", async () => {
    const w1 = await createWorkshop();
    const w2 = await createWorkshop();
    const s = await connect((await tokenFor(w1, "workshop")).token);
    s.emit("join_workshop", w2._id.toString());
    await settle();
    const own = receives(s, "new_appointment");
    io.to(`workshop_${w1._id}`).emit("new_appointment", {});
    expect(await own).toBe(true);
    const other = receives(s, "new_appointment");
    io.to(`workshop_${w2._id}`).emit("new_appointment", {});
    expect(await other).toBe(false);
  });

  it("a revoked session (logout) can no longer connect", async () => {
    const user = await createUser();
    const session = await tokenFor(user);
    const { revokeSession } = await import("../services/authTokens");
    await revokeSession(session.sid, "logout");
    await expect(connect(session.token)).rejects.toThrow(/unauthorized/);
  });
});
