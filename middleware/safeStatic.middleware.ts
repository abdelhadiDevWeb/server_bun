import express from "express";
import path from "path";
import type { NextFunction, Request, Response, RequestHandler } from "express";

/**
 * Serve an uploads sub-directory safely (C4).
 * - Only whitelisted extensions are served (anything else → 404), so a legacy or
 *   smuggled .html/.svg/.js file can never be rendered from our origin.
 * - nosniff + a sandboxing CSP on every response, even if a file slips through.
 * - Cross-origin embedding stays allowed (the website and app load these images).
 */
const TYPES: Record<string, string> = {
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

export function safeUploadsStatic(dir: string, allowedExts: string[]): RequestHandler {
  const allowed = new Set(allowedExts.map((e) => e.toLowerCase()));
  const serve = express.static(dir, {
    dotfiles: "deny",
    index: false,
    redirect: false,
    fallthrough: true,
    maxAge: "7d",
    setHeaders: (res, filePath) => {
      const type = TYPES[path.extname(filePath).toLowerCase()];
      if (type) res.setHeader("Content-Type", type);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; media-src 'self'; sandbox");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      if (type === "application/pdf") res.setHeader("Content-Disposition", "inline");
    },
  });

  return (req: Request, res: Response, next: NextFunction) => {
    const ext = path.extname(req.path).toLowerCase();
    if (!allowed.has(ext)) {
      res.status(404).end();
      return;
    }
    serve(req, res, next);
  };
}

export const IMAGE_EXTS = [".webp", ".jpg", ".jpeg", ".png", ".gif"];
