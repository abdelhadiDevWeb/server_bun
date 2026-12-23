import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import request from "supertest";
import sharp from "sharp";
import { setupTestEnv, teardownTestEnv, createUser, tokenFor, writeUpload, workDir, pngBuffer } from "./helpers";

let app: any;

beforeAll(async () => {
  app = await setupTestEnv();
});
afterAll(teardownTestEnv);

const imagesDir = () => path.join(workDir, "uploads", "images");
const listImages = () => fs.readdirSync(imagesDir());

function carForm(req: request.Test) {
  return req.field("brand", "Peugeot").field("model", "208").field("year", "2019").field("km", "1000").field("price", "100000").field("locationWilaya", "Alger").field("locationCommune", "Bab Ezzouar");
}

describe("C4 — uploads are real images, re-encoded, with server names", () => {
  it("rejects HTML disguised as PNG and leaves no file behind", async () => {
    const seller = await createUser();
    const { token } = await tokenFor(seller);
    const before = listImages();
    const res = await carForm(request(app).post("/api/car/create").set("Authorization", `Bearer ${token}`)).attach(
      "images",
      Buffer.from("<html><script>alert(document.cookie)</script></html>"),
      { filename: "evil.html", contentType: "image/png" }
    );
    expect(res.status).toBe(400);
    expect(listImages()).toEqual(before);
  });

  it("rejects SVG (scriptable) even when declared as an image", async () => {
    const seller = await createUser();
    const { token } = await tokenFor(seller);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script><rect width="10" height="10"/></svg>`;
    const res = await carForm(request(app).post("/api/car/create").set("Authorization", `Bearer ${token}`)).attach(
      "images",
      Buffer.from(svg),
      { filename: "x.png", contentType: "image/png" }
    );
    expect(res.status).toBe(400);
  });

  it("stores a real image as WebP under a random server-generated name", async () => {
    const seller = await createUser();
    const { token } = await tokenFor(seller);
    const res = await carForm(request(app).post("/api/car/create").set("Authorization", `Bearer ${token}`)).attach(
      "images",
      await pngBuffer(),
      { filename: "../../my holiday photo.php.png", contentType: "image/png" }
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const stored: string = res.body.car.images[0];
    expect(stored).toMatch(/^\/uploads\/images\/\d+-[a-f0-9]{24}\.webp$/);
    const file = path.join(workDir, stored.replace(/^\//, ""));
    const meta = await sharp(file).metadata();
    expect(meta.format).toBe("webp");
    expect(listImages().some((f) => f.includes("holiday") || f.endsWith(".upload"))).toBe(false);
  });

  it("caps very large dimensions", async () => {
    const { processImageFile } = await import("../middleware/upload.middleware");
    const big = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: "#123456" } }).png().toBuffer();
    const temp = path.join(imagesDir(), "big.upload");
    fs.writeFileSync(temp, big);
    const file: any = { path: temp, filename: "big.upload", mimetype: "image/png", size: big.length };
    await processImageFile(file);
    const meta = await sharp(file.path).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(2560);
    expect(fs.existsSync(temp)).toBe(false);
  });

  it("PDF upload must really be a PDF", async () => {
    const { processPdfFile } = await import("../middleware/upload.middleware");
    const fake = path.join(workDir, "uploads", "rdv_pdf", "fake.upload");
    fs.writeFileSync(fake, "<html>not a pdf</html>");
    await expect(processPdfFile({ path: fake, filename: "fake.upload" } as any)).rejects.toThrow();
    expect(fs.existsSync(fake)).toBe(false);

    const real = path.join(workDir, "uploads", "rdv_pdf", "real.upload");
    fs.writeFileSync(real, "%PDF-1.4\n%test\n");
    const f: any = { path: real, filename: "real.upload" };
    await processPdfFile(f);
    expect(f.filename).toMatch(/^\d+-[a-f0-9]{24}\.pdf$/);
  });
});

describe("C4 — serving uploaded files safely", () => {
  it("never serves HTML/SVG/JS from uploads, even if such a file exists on disk", async () => {
    writeUpload("images/legacy-evil.html", "<script>alert(1)</script>");
    writeUpload("images/legacy.svg", "<svg/>");
    writeUpload("users_images/x.js", "alert(1)");
    expect((await request(app).get("/uploads/images/legacy-evil.html")).status).toBe(404);
    expect((await request(app).get("/uploads/images/legacy.svg")).status).toBe(404);
    expect((await request(app).get("/uploads/users_images/x.js")).status).toBe(404);
    expect((await request(app).get("/uploads/../package.json")).status).toBe(404);
  });

  it("serves images with nosniff, a sandbox CSP and the right Content-Type", async () => {
    writeUpload("images/ok.webp", await sharp(await pngBuffer()).webp().toBuffer());
    const res = await request(app).get("/uploads/images/ok.webp");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/webp");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toContain("sandbox");
  });
});
