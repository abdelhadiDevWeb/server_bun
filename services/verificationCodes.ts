import crypto from "crypto";
import { AppConfig } from "../config/app.config";
import { EmailVerification } from "../Models/EmailVerification";

/**
 * One-time 6-digit codes (H3):
 * - generated with crypto.randomInt (CSPRNG),
 * - stored as HMAC-SHA256 only, bound to email + purpose,
 * - 15-minute expiry (TTL index), at most MAX_ATTEMPTS wrong guesses per code,
 * - never logged.
 */

export type CodePurpose = "email_verification" | "password_reset";
export type CodeAccountType = "user" | "workshop";

export const MAX_ATTEMPTS = 5;
export const CODE_TTL_MS = 15 * 60 * 1000;

export function generateNumericCode(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
}

export function normalizeCode(input: unknown): string | null {
  const digits = String(input ?? "").replace(/\D/g, "");
  return /^\d{6}$/.test(digits) ? digits : null;
}

function hashCode(email: string, purpose: CodePurpose, code: string): string {
  return crypto
    .createHmac("sha256", `${AppConfig.JwtSecret}:otp`)
    .update(`${purpose}:${email.toLowerCase().trim()}:${code}`)
    .digest("hex");
}

/** Replace any previous code for this email/type/purpose and return the new clear code. */
export async function createVerificationCode(
  email: string,
  type: CodeAccountType,
  purpose: CodePurpose
): Promise<string> {
  const normalizedEmail = email.toLowerCase().trim();
  const code = generateNumericCode();
  await EmailVerification.deleteMany({ email: normalizedEmail, type, purpose });
  await EmailVerification.create({
    email: normalizedEmail,
    type,
    purpose,
    codeHash: hashCode(normalizedEmail, purpose, code),
    attempts: 0,
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  });
  return code;
}

export type VerifyResult =
  | { ok: true; type: CodeAccountType }
  | { ok: false; reason: "invalid" | "expired" | "too_many_attempts" };

/**
 * Check a code. On success the code is consumed (deleted). On failure the attempt
 * counter of every live code for this email/purpose is incremented; codes that reach
 * MAX_ATTEMPTS are deleted, so brute force needs a new code (and a new email) every 5 guesses.
 */
export async function consumeVerificationCode(
  email: string,
  purpose: CodePurpose,
  rawCode: unknown,
  type?: CodeAccountType
): Promise<VerifyResult> {
  const normalizedEmail = email.toLowerCase().trim();
  const code = normalizeCode(rawCode);
  const filter: Record<string, unknown> = { email: normalizedEmail, purpose };
  if (type) filter.type = type;

  const docs: any[] = await EmailVerification.find(filter).lean();
  const live = docs.filter((d) => new Date(d.expiresAt) > new Date() && d.codeHash);
  if (live.length === 0) {
    return { ok: false, reason: docs.length > 0 ? "expired" : "invalid" };
  }

  if (code) {
    const expected = Buffer.from(hashCode(normalizedEmail, purpose, code), "hex");
    for (const d of live) {
      if ((d.attempts ?? 0) >= MAX_ATTEMPTS) continue;
      const stored = Buffer.from(String(d.codeHash), "hex");
      if (stored.length === expected.length && crypto.timingSafeEqual(stored, expected)) {
        // Atomic consume: only one concurrent request can win.
        const deleted = await EmailVerification.findOneAndDelete({ _id: d._id });
        if (deleted) return { ok: true, type: d.type };
      }
    }
  }

  const ids = live.map((d) => d._id);
  await EmailVerification.updateMany({ _id: { $in: ids } }, { $inc: { attempts: 1 } });
  await EmailVerification.deleteMany({ _id: { $in: ids }, attempts: { $gte: MAX_ATTEMPTS } });
  const exhausted = live.every((d) => (d.attempts ?? 0) + 1 >= MAX_ATTEMPTS);
  return { ok: false, reason: exhausted ? "too_many_attempts" : "invalid" };
}

export function verifyFailureMessage(reason: "invalid" | "expired" | "too_many_attempts"): string {
  if (reason === "expired") return "Code expiré. Demandez un nouveau code.";
  if (reason === "too_many_attempts") return "Trop de tentatives. Demandez un nouveau code.";
  return "Code invalide. Vérifiez que vous avez entré le bon code.";
}
