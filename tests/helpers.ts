/**
 * Test harness: isolated env, in-memory MongoDB, temp working directory (uploads),
 * the real Express app (app.ts). Never touches the real .env, database or uploads.
 */
import os from "os";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import http from "http";
import type { AddressInfo } from "net";
import mongoose from "mongoose";
import bcrypt from "bcrypt";
import { MongoMemoryServer } from "mongodb-memory-server";

export const TEST_JWT_SECRET = "test-jwt-secret-" + crypto.randomBytes(8).toString("hex");
export const TEST_CHARGILY_SECRET = "test_sk_" + crypto.randomBytes(8).toString("hex");

let mongo: MongoMemoryServer | null = null;
export let workDir = "";

export async function setupTestEnv() {
  Object.assign(process.env, {
    NODE_ENV: "test",
    JWT_SECRET: TEST_JWT_SECRET,
    REFRECHTOKEN: "test-refresh",
    SECRETSESSION: "test-session",
    URLFRONT: "http://localhost:3000",
    PORT: "0",
    REDIS_ENABLED: "false",
    CHARGILY_SECRET_KEY: TEST_CHARGILY_SECRET,
    REQUEST_ACCESS_LOG_ENABLED: "false",
    LOG_LEVEL: "silent",
    AUTH_CACHE_TTL_MS: "0", // revocation visible immediately in tests
    EMAIL_PROVIDER: "disabled",
    SMTP_HOST: "",
  });
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "carsure-test-"));
  for (const d of ["images", "users_images", "rdv_images", "rdv_pdf", "_cache"]) {
    fs.mkdirSync(path.join(workDir, "uploads", d), { recursive: true });
  }
  process.chdir(workDir);

  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());

  const appModule = await import("../app");
  appModule.attachFinalErrorHandler();
  return appModule.default;
}

export async function teardownTestEnv() {
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
  process.chdir(os.tmpdir());
  try {
    fs.rmSync(workDir, { recursive: true, force: true });
  } catch {
    /* Windows may keep a handle briefly */
  }
}

export async function startHttp(app: any): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}

let counter = 0;
export const PASSWORD = "Str0ng!Pass";

export async function createUser(overrides: Record<string, unknown> = {}) {
  const { User } = await import("../Models/User");
  counter++;
  return User.create({
    firstName: "Test",
    lastName: "User",
    email: `user${counter}-${Date.now()}@example.com`,
    phone: `05500${String(counter).padStart(5, "0")}${Date.now() % 1000}`,
    password: await bcrypt.hash(PASSWORD, 4),
    role: "client",
    status: true,
    verfie: true,
    ...overrides,
  });
}

export async function createWorkshop(overrides: Record<string, unknown> = {}) {
  const { Workshop } = await import("../Models/Workshop");
  counter++;
  return Workshop.create({
    name: `Garage ${counter}`,
    email: `garage${counter}-${Date.now()}@example.com`,
    adr: "Alger",
    phone: `06600${String(counter).padStart(5, "0")}${Date.now() % 1000}`,
    password: await bcrypt.hash(PASSWORD, 4),
    type: "mechanic",
    status: true,
    verfie: true,
    pushToken: "ExponentPushToken[secret-token]",
    deviceId: "device-secret-id",
    ...overrides,
  });
}

/** Issue a real session token for an account (same code path as login). */
export async function tokenFor(account: any, type: "user" | "workshop" = "user") {
  const { issueSession } = await import("../services/authTokens");
  return issueSession(account.toObject ? account.toObject() : account, type);
}

export async function createCar(ownerId: any, overrides: Record<string, unknown> = {}) {
  const { Car } = await import("../Models/Car");
  return Car.create({
    brand: "Renault",
    model: "Clio",
    year: 2018,
    km: 50000,
    price: 1500000,
    owner: ownerId,
    images: ["/uploads/images/a.webp"],
    status: "no_proccess",
    ...overrides,
  });
}

export function writeUpload(rel: string, content: Buffer | string = "x") {
  const full = path.join(workDir, "uploads", rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

export async function pngBuffer(width = 40, height = 30): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 20, b: 20 } } })
    .png()
    .toBuffer();
}
