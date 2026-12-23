import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import request from "supertest";
import { setupTestEnv, teardownTestEnv, createUser, tokenFor, createCar, writeUpload, workDir } from "./helpers";

let app: any;

beforeAll(async () => {
  app = await setupTestEnv();
});
afterAll(teardownTestEnv);

describe("resolveUploadPath (unit)", () => {
  it("accepts stored upload paths and rejects traversal / foreign paths", async () => {
    const { resolveUploadPath } = await import("../utils/uploadPaths");
    const root = path.join(workDir, "uploads");
    expect(resolveUploadPath("/uploads/images/a.webp")).toBe(path.join(root, "images", "a.webp"));
    expect(resolveUploadPath("uploads/users_images/b.png")).toBe(path.join(root, "users_images", "b.png"));
    for (const bad of [
      "../.env",
      "/uploads/../.env",
      "/uploads/images/../../.env",
      "/uploads/images/..\\..\\.env",
      "/etc/passwd",
      "C:\\Windows\\win.ini",
      "/uploads/unknown/x.png",
      "/uploads/images/a.webp\0.png",
      "/uploads/images/",
      42,
      null,
    ]) {
      expect(resolveUploadPath(bad as any), String(bad)).toBeNull();
    }
    // subdir restriction
    expect(resolveUploadPath("/uploads/rdv_pdf/x.pdf", ["images"])).toBeNull();
  });
});

describe("C1 — car update cannot delete or claim arbitrary files", () => {
  it("ignores traversal paths and other users' images in imagesToDelete / existingImages", async () => {
    const seller = await createUser();
    const other = await createUser();
    const { token } = await tokenFor(seller);

    const secret = path.join(workDir, "secret.txt");
    fs.writeFileSync(secret, "do not delete");
    const envFile = path.join(workDir, ".env");
    fs.writeFileSync(envFile, "JWT_SECRET=x");
    const own = writeUpload("images/a.webp");
    const othersImage = writeUpload("images/other.webp");
    await createCar(other._id, { images: ["/uploads/images/other.webp"] });
    const car = await createCar(seller._id, { images: ["/uploads/images/a.webp"] });

    const res = await request(app)
      .put(`/api/car/update/${car._id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({
        imagesToDelete: ["../secret.txt", "/uploads/../.env", "../.env", "/uploads/images/other.webp"],
        existingImages: ["/uploads/images/a.webp", "../../etc/passwd", "/uploads/images/other.webp"],
      });

    expect(res.status).toBe(200);
    expect(fs.existsSync(secret)).toBe(true);
    expect(fs.existsSync(envFile)).toBe(true);
    expect(fs.existsSync(othersImage)).toBe(true);
    expect(fs.existsSync(own)).toBe(true);
    // Foreign / traversal paths were not attached to the car
    expect(res.body.car.images).toEqual(["/uploads/images/a.webp"]);
  });

  it("still deletes the car's own image when the owner removes it", async () => {
    const seller = await createUser();
    const { token } = await tokenFor(seller);
    const keep = writeUpload("images/keep.webp");
    const drop = writeUpload("images/drop.webp");
    const car = await createCar(seller._id, { images: ["/uploads/images/keep.webp", "/uploads/images/drop.webp"] });

    const res = await request(app)
      .put(`/api/car/update/${car._id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ imagesToDelete: ["/uploads/images/drop.webp"], existingImages: ["/uploads/images/keep.webp"] });

    expect(res.status).toBe(200);
    expect(res.body.car.images).toEqual(["/uploads/images/keep.webp"]);
    expect(fs.existsSync(drop)).toBe(false);
    expect(fs.existsSync(keep)).toBe(true);
  });

  it("refuses to remove the last image (and deletes nothing)", async () => {
    const seller = await createUser();
    const { token } = await tokenFor(seller);
    const only = writeUpload("images/only.webp");
    const car = await createCar(seller._id, { images: ["/uploads/images/only.webp"] });

    const res = await request(app)
      .put(`/api/car/update/${car._id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ imagesToDelete: ["/uploads/images/only.webp"], existingImages: [] });

    expect(res.status).toBe(400);
    expect(fs.existsSync(only)).toBe(true);
  });

  it("another seller cannot modify the car (403) and nothing is deleted", async () => {
    const owner = await createUser();
    const attacker = await createUser();
    const { token } = await tokenFor(attacker);
    const img = writeUpload("images/victim.webp");
    const car = await createCar(owner._id, { images: ["/uploads/images/victim.webp"] });

    const res = await request(app)
      .put(`/api/car/update/${car._id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ imagesToDelete: ["/uploads/images/victim.webp"] });

    expect(res.status).toBe(403);
    expect(fs.existsSync(img)).toBe(true);
  });

  it("deleting a car with a planted traversal path (legacy data) never deletes outside uploads/images", async () => {
    const seller = await createUser();
    const { token } = await tokenFor(seller);
    const secret = path.join(workDir, "legacy-secret.txt");
    fs.writeFileSync(secret, "keep");
    const img = writeUpload("images/car.webp");
    const car = await createCar(seller._id, { images: ["/uploads/images/car.webp", "../legacy-secret.txt", "/uploads/../legacy-secret.txt"] });

    const res = await request(app).delete(`/api/car/delete/${car._id}`).set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(fs.existsSync(secret)).toBe(true);
    expect(fs.existsSync(img)).toBe(false);
  });
});
