import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import { setupTestEnv, teardownTestEnv, createUser, createWorkshop, createCar, PASSWORD } from "./helpers";

vi.mock("../services/emailService", async (orig) => {
  const real: any = await orig();
  return { ...real, sendVerificationEmail: vi.fn(async () => true), sendPasswordResetEmail: vi.fn(async () => true) };
});

let app: any;
beforeAll(async () => {
  app = await setupTestEnv();
});
afterAll(teardownTestEnv);

describe("P3 — workshop registration cannot self-verify or self-certify", () => {
  it("a newly registered workshop is unverified and uncertified, even if it sends the flags", async () => {
    const email = `newgarage-${Date.now()}@example.com`;
    const res = await request(app).post("/api/auth/register/workshop").send({
      name: "Garage Nouveau",
      email,
      adr: "12 rue Didouche Mourad, Alger",
      phone: "0661234567",
      type: "mechanic",
      password: PASSWORD,
      locationLat: 36.75,
      locationLng: 3.06,
      verfie: true,
      certifie: true,
      status: true,
    });
    expect([200, 201]).toContain(res.status);
    const { Workshop } = await import("../Models/Workshop");
    const w: any = await Workshop.findOne({ email }).lean();
    expect(w.verfie).toBe(false);
    expect(w.certifie).toBe(false);

    const login = await request(app).post("/api/auth/login").send({ email, password: PASSWORD });
    expect(login.status).toBe(403);
    expect(login.body.needsVerification).toBe(true);
    expect(login.body.token).toBeUndefined();
  });
});

describe("P3 — public car history exposes no private data", () => {
  it("returns finished appointments without owner id or workshop contact details", async () => {
    const owner = await createUser();
    const garage = await createWorkshop({ certifie: true });
    const car = await createCar(owner._id);
    const { RendezVousWorkshop } = await import("../Models/RendezVousWorkshop");
    await RendezVousWorkshop.create({
      id_workshop: garage._id,
      id_owner_car: owner._id,
      id_car: car._id,
      date: new Date(),
      time: "10:00",
      status: "finish",
    });
    const res = await request(app).get(`/api/rdv-workshop/car/${car._id}`);
    expect(res.status).toBe(200);
    expect(res.body.appointments).toHaveLength(1);
    const apt = res.body.appointments[0];
    expect(apt.id_workshop.name).toBe(garage.name);
    expect(apt.id_workshop.certifie).toBe(true);
    expect(apt.id_owner_car).toBeUndefined();
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(garage.email);
    expect(text).not.toContain(garage.phone);
    expect(text).not.toContain(String(owner._id));
  });

  it("rejects malformed ids without leaking internals", async () => {
    const res = await request(app).get(`/api/rdv-workshop/car/not-an-id`);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toMatch(/Cast to ObjectId|mongoose/i);
  });

  it("valid but unknown id returns an empty history", async () => {
    const res = await request(app).get(`/api/rdv-workshop/car/${new mongoose.Types.ObjectId()}`);
    expect(res.status).toBe(200);
    expect(res.body.appointments).toEqual([]);
  });
});

describe("P3 — 5xx responses carry no internal error text", () => {
  it("strips error/details/stack from 5xx JSON bodies", async () => {
    // Exercised through the real app by forcing a DB failure.
    const { Car } = await import("../Models/Car");
    const spy = vi.spyOn(Car, "findById").mockImplementation(() => {
      throw new Error("MongoServerError: secret internal detail at 10.0.0.5");
    });
    const res = await request(app).get(`/api/car/${new mongoose.Types.ObjectId()}`);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain("secret internal detail");
  });
});

describe("P3 — paid geocoding proxy is rate limited", () => {
  it("returns 429 after the per-IP budget is spent (no upstream call needed)", async () => {
    let last = 0;
    for (let i = 0; i < 45; i++) {
      // Missing query → handled locally with 400, but still counts against the budget.
      last = (await request(app).get("/api/geocode/search")).status;
      if (last === 429) break;
    }
    expect(last).toBe(429);
  });
});

describe("P10 — health endpoints", () => {
  it("liveness keeps its old shape; readiness reports MongoDB", async () => {
    const live = await request(app).get("/api/health");
    expect(live.status).toBe(200);
    expect(live.body.status).toBe("ok");
    const ready = await request(app).get("/api/health/ready");
    expect(ready.status).toBe(200);
    expect(ready.body.services.mongodb).toBe(true);
    expect(JSON.stringify(ready.body)).not.toMatch(/mongodb:\/\/|password/i);
  });
});
