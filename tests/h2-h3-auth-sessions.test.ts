import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";
import { setupTestEnv, teardownTestEnv, createUser, tokenFor, PASSWORD, TEST_JWT_SECRET } from "./helpers";

// No real email is ever sent: codes are captured here instead.
const sentCodes: Record<string, string> = {};
vi.mock("../services/emailService", () => ({
  sendVerificationEmail: vi.fn(async (email: string, code: string) => {
    sentCodes[`verify:${email}`] = code;
    return true;
  }),
  sendPasswordResetEmail: vi.fn(async (email: string, code: string) => {
    sentCodes[`reset:${email}`] = code;
    return true;
  }),
}));

let app: any;
let EmailVerification: any;

beforeAll(async () => {
  app = await setupTestEnv();
  ({ EmailVerification } = await import("../Models/EmailVerification"));
});
afterAll(teardownTestEnv);

const me = (token: string) => request(app).get("/api/auth/me").set("Authorization", `Bearer ${token}`);

describe("H2 — sessions: login, refresh rotation, logout, revocation", () => {
  it("login returns an access token and a refresh token; access works", async () => {
    const user = await createUser();
    const res = await request(app).post("/api/auth/login").send({ email: user.email, password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    expect(res.body.refreshToken).toBeTruthy();
    expect(res.body.user.password).toBeUndefined();
    expect(res.body.user.tokenVersion).toBeUndefined();
    expect((await me(res.body.token)).status).toBe(200);
  });

  it("refresh rotates the token; replaying the old refresh token revokes the whole session", async () => {
    const user = await createUser();
    const s = await tokenFor(user);
    const r1 = await request(app).post("/api/auth/refresh").send({ refreshToken: s.refreshToken });
    expect(r1.status).toBe(200);
    expect(r1.body.refreshToken).not.toBe(s.refreshToken);
    expect((await me(r1.body.token)).status).toBe(200);

    // Attacker replays the stolen (already used) refresh token
    const replay = await request(app).post("/api/auth/refresh").send({ refreshToken: s.refreshToken });
    expect(replay.status).toBe(401);
    // ...which kills the session for everyone holding it
    expect((await me(r1.body.token)).status).toBe(401);
    expect((await request(app).post("/api/auth/refresh").send({ refreshToken: r1.body.refreshToken })).status).toBe(401);
  });

  it("logout invalidates the token server-side", async () => {
    const user = await createUser();
    const { token } = await tokenFor(user);
    expect((await request(app).post("/api/auth/logout").set("Authorization", `Bearer ${token}`)).status).toBe(200);
    expect((await me(token)).status).toBe(401);
  });

  it("logout-all invalidates every session of the account", async () => {
    const user = await createUser();
    const a = await tokenFor(user);
    const b = await tokenFor(user);
    await request(app).post("/api/auth/logout-all").set("Authorization", `Bearer ${a.token}`);
    expect((await me(a.token)).status).toBe(401);
    expect((await me(b.token)).status).toBe(401);
  });

  it("legacy tokens (issued before this change, no session id) keep working until a revocation event", async () => {
    const user = await createUser();
    const legacy = jwt.sign({ id: user._id.toString(), email: user.email, type: "user", role: "client" }, TEST_JWT_SECRET, { expiresIn: "7d" });
    expect((await me(legacy)).status).toBe(200);
    const { revokeAllSessions } = await import("../services/authTokens");
    await revokeAllSessions(user._id.toString(), "user", "test");
    expect((await me(legacy)).status).toBe(401);
  });

  it("banned accounts are refused on login and on every request", async () => {
    const user = await createUser();
    const { token } = await tokenFor(user);
    const { User } = await import("../Models/User");
    await User.updateOne({ _id: user._id }, { banned: true });
    expect((await me(token)).status).toBe(403);
    const login = await request(app).post("/api/auth/login").send({ email: user.email, password: PASSWORD });
    expect(login.status).toBe(403);
    expect(login.body.token).toBeUndefined();
  });

  it("the API ignores the token cookie (no ambient-cookie auth → no CSRF)", async () => {
    const user = await createUser();
    const { token } = await tokenFor(user);
    const res = await request(app).get("/api/auth/me").set("Cookie", `token=${token}`);
    expect(res.status).toBe(401);
  });

  it("a password reset token cannot be used as an access token", async () => {
    const user = await createUser();
    const reset = jwt.sign({ id: user._id.toString(), email: user.email, type: "user", purpose: "password_reset" }, TEST_JWT_SECRET);
    expect((await me(reset)).status).toBe(401);
  });

  it("changing the password logs out other devices and returns a fresh token", async () => {
    const user = await createUser();
    const other = await tokenFor(user);
    const current = await tokenFor(user);
    const res = await request(app)
      .put("/api/auth/password")
      .set("Authorization", `Bearer ${current.token}`)
      .send({ currentPassword: PASSWORD, newPassword: "N3w!Passw0rd" });
    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    expect((await me(other.token)).status).toBe(401);
    expect((await me(current.token)).status).toBe(401);
    expect((await me(res.body.token)).status).toBe(200);
  });
});

describe("H3 — verification codes and password reset", () => {
  it("full reset flow: generic answer, hashed code, single-use reset token, old sessions revoked", async () => {
    const user = await createUser();
    const old = await tokenFor(user);

    const unknown = await request(app).post("/api/auth/forgot-password/request").send({ email: "nobody@example.com" });
    const known = await request(app).post("/api/auth/forgot-password/request").send({ email: user.email });
    expect(unknown.status).toBe(200);
    expect(known.status).toBe(200);
    expect(unknown.body.message).toBe(known.body.message); // no account enumeration
    expect(known.body.accountType).toBeUndefined();

    const stored: any = await EmailVerification.findOne({ email: user.email, purpose: "password_reset" }).select("+code").lean();
    const code = sentCodes[`reset:${user.email}`];
    expect(code).toMatch(/^\d{6}$/);
    expect(stored.code ?? null).toBeNull(); // clear code never stored
    expect(stored.codeHash).toMatch(/^[a-f0-9]{64}$/);

    const verify = await request(app).post("/api/auth/forgot-password/verify-code").send({ email: user.email, code, type: "workshop" });
    expect(verify.status).toBe(200); // client-sent type is ignored
    const { resetToken } = verify.body;

    const reset = await request(app).post("/api/auth/forgot-password/reset").send({ resetToken, newPassword: "Res3t!Passw0rd" });
    expect(reset.status).toBe(200);
    expect((await me(old.token)).status).toBe(401); // old sessions revoked

    // reset token is single-use (rate limiter may also answer 429 — both are refusals)
    const again = await request(app).post("/api/auth/forgot-password/reset").send({ resetToken, newPassword: "An0ther!Pass" });
    expect([401, 429]).toContain(again.status);
    const login = await request(app).post("/api/auth/login").send({ email: user.email, password: "Res3t!Passw0rd" });
    expect(login.status).toBe(200);
  });

  it("a code is destroyed after 5 wrong attempts (brute force needs a fresh code)", async () => {
    const { createVerificationCode, consumeVerificationCode, MAX_ATTEMPTS } = await import("../services/verificationCodes");
    const email = "bruteforce@example.com";
    const code = await createVerificationCode(email, "user", "email_verification");
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const r = await consumeVerificationCode(email, "email_verification", wrong);
      expect(r.ok).toBe(false);
    }
    const late = await consumeVerificationCode(email, "email_verification", code);
    expect(late.ok).toBe(false);
  });

  it("a correct code works once only", async () => {
    const { createVerificationCode, consumeVerificationCode } = await import("../services/verificationCodes");
    const email = "once@example.com";
    const code = await createVerificationCode(email, "workshop", "email_verification");
    const [a, b] = await Promise.all([
      consumeVerificationCode(email, "email_verification", code),
      consumeVerificationCode(email, "email_verification", code),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect((a.ok ? a : (b as any)).type).toBe("workshop");
  });

  it("codes come from a CSPRNG and are always 6 digits", async () => {
    const { generateNumericCode } = await import("../services/verificationCodes");
    const codes = new Set(Array.from({ length: 500 }, generateNumericCode));
    for (const c of codes) expect(c).toMatch(/^\d{6}$/);
    expect(codes.size).toBeGreaterThan(490);
  });
});

describe("H2 — admin ban endpoint", () => {
  it("only admins can ban; a ban revokes sessions immediately", async () => {
    const admin = await createUser({ role: "admin" });
    const target = await createUser();
    const seller = await createUser();
    const targetSession = await tokenFor(target);
    const sellerToken = (await tokenFor(seller)).token;
    const adminToken = (await tokenFor(admin)).token;

    const denied = await request(app)
      .put(`/api/admin/accounts/user/${target._id}/ban`)
      .set("Authorization", `Bearer ${sellerToken}`)
      .send({ banned: true });
    expect(denied.status).toBe(403);
    expect((await me(targetSession.token)).status).toBe(200);

    const ok = await request(app)
      .put(`/api/admin/accounts/user/${target._id}/ban`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ banned: true });
    expect(ok.status).toBe(200);
    const after = await me(targetSession.token);
    expect(after.status).toBe(403); // banned is reported explicitly
    expect(after.body.code).toBe("account_banned");
    const refresh = await request(app).post("/api/auth/refresh").send({ refreshToken: targetSession.refreshToken });
    expect(refresh.status).not.toBe(200);
  });
});
