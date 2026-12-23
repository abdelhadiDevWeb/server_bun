import { Router } from "express";
import type { Request, Response } from "express";
import path from "path";
import { existsSync, mkdirSync } from "fs";
import { createHash } from "crypto";
import sharp from "sharp";

const router = Router();

const WIDTHS = [160, 320, 480, 640, 960, 1280, 1920];
const QUALITIES = [50, 65, 75, 85];
const MAX_CONCURRENT_RESIZES = Math.max(1, Number(process.env.MAX_CONCURRENT_RESIZES) || 4);
let active = 0;

/** Closest allowed value (exported for tests). */
export function snap(value: number, allowed: number[]): number {
  return allowed.reduce((best, v) => (Math.abs(v - value) < Math.abs(best - value) ? v : best), allowed[0]);
}

const uploadsRoot = path.resolve(process.cwd(), "uploads");
const cacheRoot = path.join(uploadsRoot, "_cache");

const ALLOWED_PREFIXES = [
  "/uploads/images/",
  "/uploads/users_images/",
  "/uploads/rdv_images/",
];

function isAllowedImagePath(relativeUrlPath: string): boolean {
  const normalized = relativeUrlPath.replace(/\\/g, "/");
  if (!ALLOWED_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return false;
  }
  if (normalized.includes("..")) return false;
  return true;
}

function resolveSourceFile(relativeUrlPath: string): string | null {
  const normalized = relativeUrlPath.replace(/\\/g, "/");
  if (!isAllowedImagePath(normalized)) return null;
  const diskPath = path.resolve(uploadsRoot, normalized.replace(/^\/uploads\//, ""));
  if (!diskPath.startsWith(uploadsRoot)) return null;
  if (!existsSync(diskPath)) return null;
  return diskPath;
}

function cacheFilePath(sourcePath: string, width: number, quality: number): string {
  const hash = createHash("sha1")
    .update(`${sourcePath}|w${width}|q${quality}`)
    .digest("hex");
  return path.join(cacheRoot, `${hash}.webp`);
}

router.get("/image", async (req: Request, res: Response) => {
  try {
    const rawPath = String(req.query.path ?? "").trim();
    if (!rawPath) {
      return res.status(400).json({ ok: false, message: "path required" });
    }

    // H4: snap to a fixed set → at most |WIDTHS| x |QUALITIES| cached variants per image.
    const width = snap(Number(req.query.w) || 960, WIDTHS);
    const quality = snap(Number(req.query.q) || 75, QUALITIES);

    const sourcePath = resolveSourceFile(rawPath);
    if (!sourcePath) {
      return res.status(404).json({ ok: false, message: "image not found" });
    }

    if (!existsSync(cacheRoot)) {
      mkdirSync(cacheRoot, { recursive: true });
    }

    const cached = cacheFilePath(sourcePath, width, quality);
    if (!existsSync(cached)) {
      if (active >= MAX_CONCURRENT_RESIZES) {
        res.setHeader("Retry-After", "1");
        return res.status(503).json({ ok: false, message: "busy" });
      }
      active++;
      try {
        await sharp(sourcePath, { limitInputPixels: 50_000_000 })
          .rotate()
          .resize({ width, withoutEnlargement: true })
          .webp({ quality })
          .toFile(cached);
      } finally {
        active--;
      }
    }

    const cacheName = path.basename(cached);
    return res.redirect(302, `/uploads/_cache/${cacheName}`);
  } catch (err: unknown) {
    console.error("image resize failed:", err instanceof Error ? err.message : err);
    return res.status(500).json({ ok: false, message: "image resize failed" });
  }
});

export default router;
