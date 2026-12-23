import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "crypto";
import request from "supertest";
import { setupTestEnv, teardownTestEnv, createUser, tokenFor, createCar, TEST_CHARGILY_SECRET } from "./helpers";

let app: any;
let Sponsor: any;
let AbonnementSponsor: any;

beforeAll(async () => {
  app = await setupTestEnv();
  ({ Sponsor } = await import("../Models/Sponsor"));
  ({ AbonnementSponsor } = await import("../Models/AbonnementSponsor"));
});
afterAll(teardownTestEnv);

async function sellerWithCar() {
  const seller = await createUser();
  const car = await createCar(seller._id, { vin: undefined });
  const { token } = await tokenFor(seller);
  return { seller, car, token };
}

function signedWebhook(payload: object, secret = TEST_CHARGILY_SECRET) {
  const raw = JSON.stringify(payload);
  const signature = crypto.createHmac("sha256", secret).update(raw).digest("hex");
  return { raw, signature };
}

describe("C3 — sponsorship price and activation are server-controlled", () => {
  it("refuses a sponsorship without a plan (old free-sponsor exploit)", async () => {
    const { car, token } = await sellerWithCar();
    const res = await request(app)
      .post("/api/sponsor/create")
      .set("Authorization", `Bearer ${token}`)
      .send({ id_car: car._id.toString(), duration: 365 });
    expect(res.status).toBe(400);
    expect(await Sponsor.countDocuments({ id_car: car._id })).toBe(0);
  });

  it("ignores client-supplied price, duration and start date", async () => {
    const { car, token } = await sellerWithCar();
    const plan = await AbonnementSponsor.create({ duration: 30, price: 5000 });
    const res = await request(app)
      .post("/api/sponsor/create")
      .set("Authorization", `Bearer ${token}`)
      .send({ id_car: car._id.toString(), id_abonnement: plan._id.toString(), price: 0, duration: 365, start_date: "2020-01-01" });
    expect(res.status).toBeLessThan(300);
    const s = await Sponsor.findOne({ id_car: car._id }).lean();
    expect(s.price).toBe(5000);
    expect(s.duration).toBe(30);
    expect(s.payment_status).toBe("pending");
    expect(s.status).toBe(false);
  });

  it("a free plan defined by an admin (price 0) activates immediately", async () => {
    const { car, token } = await sellerWithCar();
    const plan = await AbonnementSponsor.create({ duration: 7, price: 0 });
    const res = await request(app)
      .post("/api/sponsor/create")
      .set("Authorization", `Bearer ${token}`)
      .send({ id_car: car._id.toString(), id_abonnement: plan._id.toString() });
    expect(res.status).toBeLessThan(300);
    const s = await Sponsor.findOne({ id_car: car._id }).lean();
    expect(s.status).toBe(true);
    expect(s.duration).toBe(7);
  });

  it("cannot sponsor someone else's car", async () => {
    const { car } = await sellerWithCar();
    const attacker = await createUser();
    const { token } = await tokenFor(attacker);
    const plan = await AbonnementSponsor.create({ duration: 7, price: 0 });
    const res = await request(app)
      .post("/api/sponsor/create")
      .set("Authorization", `Bearer ${token}`)
      .send({ id_car: car._id.toString(), id_abonnement: plan._id.toString() });
    expect(res.status).toBe(403);
  });
});

describe("C3 — Chargily webhook", () => {
  async function pendingSponsor(price = 5000) {
    const { seller, car } = await sellerWithCar();
    return Sponsor.create({
      id_car: car._id,
      id_owner: seller._id,
      start_date: new Date(),
      end_date: new Date(),
      duration: 30,
      price,
      status: false,
      payment_status: "pending",
      chargily_checkout_id: "chk_" + crypto.randomBytes(4).toString("hex"),
    });
  }

  it("rejects a forged webhook (bad or missing signature)", async () => {
    const sponsor = await pendingSponsor();
    const payload = { type: "checkout.paid", data: { id: sponsor.chargily_checkout_id, amount: 5000, metadata: { sponsor_id: sponsor._id.toString() } } };
    const { raw } = signedWebhook(payload, "attacker-secret");
    const bad = await request(app)
      .post("/api/sponsor/webhook/chargily")
      .set("Content-Type", "application/json")
      .set("signature", crypto.createHmac("sha256", "attacker-secret").update(raw).digest("hex"))
      .send(raw);
    expect(bad.status).toBe(403);
    const none = await request(app).post("/api/sponsor/webhook/chargily").set("Content-Type", "application/json").send(raw);
    expect(none.status).toBe(403);
    expect((await Sponsor.findById(sponsor._id).lean()).payment_status).toBe("pending");
  });

  it("does not activate when the paid amount is lower than the price", async () => {
    const sponsor = await pendingSponsor(5000);
    const { raw, signature } = signedWebhook({
      type: "checkout.paid",
      data: { id: sponsor.chargily_checkout_id, amount: 1, metadata: { sponsor_id: sponsor._id.toString() } },
    });
    const res = await request(app).post("/api/sponsor/webhook/chargily").set("Content-Type", "application/json").set("signature", signature).send(raw);
    expect(res.status).toBe(200);
    expect((await Sponsor.findById(sponsor._id).lean()).status).toBe(false);
  });

  it("does not activate a sponsor with another sponsor's checkout id", async () => {
    const target = await pendingSponsor(5000);
    const { raw, signature } = signedWebhook({
      type: "checkout.paid",
      data: { id: "chk_other", amount: 5000, metadata: { sponsor_id: target._id.toString() } },
    });
    await request(app).post("/api/sponsor/webhook/chargily").set("Content-Type", "application/json").set("signature", signature).send(raw);
    expect((await Sponsor.findById(target._id).lean()).status).toBe(false);
  });

  it("activates exactly once on a valid paid webhook (replay is idempotent)", async () => {
    const sponsor = await pendingSponsor(5000);
    const payload = {
      type: "checkout.paid",
      data: { id: sponsor.chargily_checkout_id, amount: 5000, metadata: { sponsor_id: sponsor._id.toString() } },
    };
    const { raw, signature } = signedWebhook(payload);
    const first = await request(app).post("/api/sponsor/webhook/chargily").set("Content-Type", "application/json").set("signature", signature).send(raw);
    expect(first.status).toBe(200);
    const after1: any = await Sponsor.findById(sponsor._id).lean();
    expect(after1.status).toBe(true);
    expect(after1.payment_status).toBe("paid");

    await new Promise((r) => setTimeout(r, 20));
    const results = await Promise.all(
      [1, 2, 3].map(() =>
        request(app).post("/api/sponsor/webhook/chargily").set("Content-Type", "application/json").set("signature", signature).send(raw)
      )
    );
    results.forEach((r) => expect(r.status).toBe(200));
    const after2: any = await Sponsor.findById(sponsor._id).lean();
    expect(after2.paid_at.getTime()).toBe(after1.paid_at.getTime());
    expect(after2.end_date.getTime()).toBe(after1.end_date.getTime());
  });

  it("a failed/expired event never cancels an already paid sponsor", async () => {
    const sponsor = await pendingSponsor(5000);
    await Sponsor.updateOne({ _id: sponsor._id }, { payment_status: "paid", status: true });
    const { raw, signature } = signedWebhook({
      type: "checkout.expired",
      data: { id: sponsor.chargily_checkout_id, metadata: { sponsor_id: sponsor._id.toString() } },
    });
    await request(app).post("/api/sponsor/webhook/chargily").set("Content-Type", "application/json").set("signature", signature).send(raw);
    const s: any = await Sponsor.findById(sponsor._id).lean();
    expect(s.payment_status).toBe("paid");
    expect(s.status).toBe(true);
  });
});
