import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { setupTestEnv, teardownTestEnv, createUser, createWorkshop, tokenFor, createCar } from "./helpers";

let app: any;

beforeAll(async () => {
  app = await setupTestEnv();
});
afterAll(teardownTestEnv);

describe("H1 — public responses expose no private data", () => {
  it("public user profile hides email/phone from anonymous visitors, shows them to signed-in users", async () => {
    const seller = await createUser();
    const buyer = await createUser();
    const anon = await request(app).get(`/api/auth/user/${seller._id}`);
    expect(anon.status).toBe(200);
    expect(anon.body.user.firstName).toBe("Test");
    expect(anon.body.user.email).toBeUndefined();
    expect(anon.body.user.phone).toBeUndefined();
    expect(anon.body.user.role).toBeUndefined();

    const { token } = await tokenFor(buyer);
    const authed = await request(app).get(`/api/auth/user/${seller._id}`).set("Authorization", `Bearer ${token}`);
    expect(authed.body.user.email).toBe(seller.email);
    expect(authed.body.user.phone).toBe(seller.phone);
  });

  it("admin accounts are not exposed by the public profile endpoint", async () => {
    const admin = await createUser({ role: "admin" });
    expect((await request(app).get(`/api/auth/user/${admin._id}`)).status).toBe(404);
  });

  it("workshop listings never contain push tokens, device ids or passwords", async () => {
    const w = await createWorkshop();
    for (const url of ["/api/workshop/all", `/api/workshop/${w._id}`, "/api/workshop/active?fresh=1"]) {
      const res = await request(app).get(url);
      expect(res.status, url).toBe(200);
      const text = JSON.stringify(res.body);
      expect(text, url).not.toContain("secret-token");
      expect(text, url).not.toContain("device-secret-id");
      expect(text, url).not.toContain("$2b$");
    }
  });

  it("certified sellers list does not leak exact GPS position or device data", async () => {
    await createUser({ certifie: true, locationLat: 36.75, locationLng: 3.06, pushToken: "ExponentPushToken[x]" });
    const res = await request(app).get("/api/user/certified-sellers");
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain("36.75");
    expect(text).not.toContain("ExponentPushToken");
  });
});

describe("H4 — resource abuse", () => {
  it("rejects oversized JSON bodies with a JSON 413", async () => {
    const big = { data: "x".repeat(2 * 1024 * 1024) };
    const res = await request(app).post("/api/auth/login").send(big);
    expect(res.status).toBe(413);
    expect(res.body.ok).toBe(false);
  });

  it("search filters are treated as literal text (no regex injection / ReDoS)", async () => {
    const seller = await createUser();
    await createCar(seller._id, { brand: "Renault", status: "actif" });
    const evil = await request(app).get("/api/car/active").query({ brand: "(a+)+$" });
    expect(evil.status).toBe(200);
    expect(evil.body.cars ?? evil.body.data ?? []).toHaveLength(0);
    const wildcard = await request(app).get("/api/car/active").query({ brand: ".*" });
    expect((wildcard.body.cars ?? wildcard.body.data ?? []).length).toBe(0);
    const literal = await request(app).get("/api/car/active").query({ brand: "renau" });
    expect((literal.body.cars ?? literal.body.data ?? []).length).toBeGreaterThan(0);
  });

  it("image resize widths/qualities snap to a fixed set", async () => {
    const { snap } = await import("../Router/media");
    expect(snap(1, [160, 320])).toBe(160);
    expect(snap(99999, [160, 320, 1920])).toBe(1920);
    expect(snap(333, [160, 320, 480])).toBe(320);
  });
});

describe("H5 — admin-only operational endpoints", () => {
  const adminRoutes: Array<[string, string]> = [
    ["get", "/api/admin/metrics-summary"],
    ["get", "/api/metrics"],
    ["post", "/api/cache/warmup"],
  ];

  it("an Authorization header alone grants nothing", async () => {
    for (const [m, url] of adminRoutes) {
      const res = await (request(app) as any)[m](url).set("Authorization", "Bearer anything");
      expect(res.status, url).toBe(401);
    }
  });

  it("a seller is refused (403)", async () => {
    const seller = await createUser();
    const { token } = await tokenFor(seller);
    for (const [m, url] of adminRoutes) {
      const res = await (request(app) as any)[m](url).set("Authorization", `Bearer ${token}`);
      expect(res.status, url).toBe(403);
    }
  });

  it("an admin is allowed", async () => {
    const admin = await createUser({ role: "admin" });
    const { token } = await tokenFor(admin);
    const res = await request(app).get("/api/admin/metrics-summary").set("Authorization", `Bearer ${token}`);
    expect([200, 500]).toContain(res.status); // 500 only if metrics collection itself fails
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
  });

  it("Prometheus /metrics is hidden without METRICS_TOKEN", async () => {
    expect((await request(app).get("/metrics")).status).toBe(404);
  });

  it("unknown API routes answer JSON 404", async () => {
    const res = await request(app).get("/api/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.body.ok).toBe(false);
  });
});
