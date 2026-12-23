import path from "path";
import { promises as fsp } from "fs";

/**
 * Safe handling of paths that point into the uploads directory.
 *
 * Every stored upload path (e.g. "/uploads/images/abc.webp" or the legacy
 * "uploads/users_images/abc.png") must go through `resolveUploadPath` before it
 * touches the filesystem. It refuses anything that would escape the uploads
 * directory or a given sub-directory (path traversal, absolute paths, NUL bytes).
 */

export const UPLOAD_SUBDIRS = [
  "images",
  "users_images",
  "rdv_images",
  "rdv_pdf",
  "pdf",
  "video",
  "_cache",
] as const;
export type UploadSubdir = (typeof UPLOAD_SUBDIRS)[number];

export function getUploadsRoot(): string {
  return path.resolve(process.cwd(), "uploads");
}

/**
 * Resolve a stored upload URL path to an absolute file path inside
 * `uploads/<subdir>`. Returns null when the path is malformed or escapes it.
 */
export function resolveUploadPath(
  storedPath: unknown,
  allowedSubdirs: readonly UploadSubdir[] = UPLOAD_SUBDIRS
): string | null {
  if (typeof storedPath !== "string") return null;
  const raw = storedPath.trim();
  if (!raw || raw.length > 512 || raw.includes("\0")) return null;

  // Accept "/uploads/x/y" and the legacy "uploads/x/y"; nothing else.
  const normalized = raw.replace(/\\/g, "/");
  const match = /^\/?uploads\/([^/]+)\/(.+)$/.exec(normalized);
  if (!match) return null;

  const subdir = match[1] as UploadSubdir;
  const rest = match[2];
  if (!allowedSubdirs.includes(subdir)) return null;
  if (rest.split("/").some((seg) => seg === ".." || seg === "." || seg === "")) return null;

  const base = path.join(getUploadsRoot(), subdir);
  const full = path.resolve(base, rest);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

/** Delete a stored upload. Silently ignores missing files and unsafe paths. */
export async function safeUnlinkUpload(
  storedPath: unknown,
  allowedSubdirs: readonly UploadSubdir[] = UPLOAD_SUBDIRS
): Promise<boolean> {
  const full = resolveUploadPath(storedPath, allowedSubdirs);
  if (!full) return false;
  try {
    await fsp.unlink(full);
    return true;
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      console.error("Upload delete failed:", err?.code ?? err);
    }
    return false;
  }
}

/** Delete a file multer just wrote (absolute temp path). */
export async function safeUnlinkTemp(absPath: unknown): Promise<void> {
  if (typeof absPath !== "string" || !absPath) return;
  const full = path.resolve(absPath);
  const root = getUploadsRoot();
  if (!full.startsWith(root + path.sep)) return;
  try {
    await fsp.unlink(full);
  } catch {
    /* already gone */
  }
}

/** Remove every file multer stored for this request (req.file / req.files). */
export async function cleanupRequestFiles(req: {
  file?: Express.Multer.File;
  files?: unknown;
}): Promise<void> {
  const files: Express.Multer.File[] = [];
  if (req.file) files.push(req.file);
  if (Array.isArray(req.files)) files.push(...(req.files as Express.Multer.File[]));
  else if (req.files && typeof req.files === "object") {
    for (const list of Object.values(req.files as Record<string, Express.Multer.File[]>)) {
      files.push(...list);
    }
  }
  await Promise.all(files.map((f) => safeUnlinkTemp(f.path)));
}

/**
 * Parse a list of image paths sent by a client (JSON string or array).
 * Only strings are kept; the list is capped to avoid abuse.
 */
export function parseClientPathList(input: unknown, max = 50): string[] {
  let value = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string").slice(0, max);
}
