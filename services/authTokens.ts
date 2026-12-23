import crypto from "crypto";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { AppConfig } from "../config/app.config";
import { User } from "../Models/User";
import { Workshop } from "../Models/Workshop";
import { Session } from "../Models/Session";

/**
 * Access/refresh token lifecycle (H2).
 *
 * - Access token: short JWT (HS256 only) carrying id, type, role, `tv` (token version)
 *   and `sid` (session id). Lifetime: ACCESS_TOKEN_TTL (default "7d" so clients that
 *   do not refresh yet keep working; lower it to e.g. "15m" once every client refreshes).
 * - Refresh token: 48 random bytes, stored only as SHA-256 hash, rotated on every use,
 *   with reuse detection (a replayed old refresh token revokes the session).
 * - Every authenticated request re-checks: account exists, not banned, token version
 *   matches, session not revoked. Results are cached for a few seconds per process.
 */

export type AccountType = "user" | "workshop";

export interface AuthPrincipal {
  id: string;
  email: string;
  type: AccountType;
  role?: string;
  sid?: string;
}

export class AuthError extends Error {
  constructor(
    public status: 401 | 403,
    message: string,
    public code: string
  ) {
    super(message);
  }
}

const ACCESS_TTL = process.env.ACCESS_TOKEN_TTL || "7d";
const REFRESH_TTL_DAYS = Math.max(1, Number(process.env.REFRESH_TOKEN_TTL_DAYS) || 30);
const CACHE_TTL_MS = Math.max(0, Number(process.env.AUTH_CACHE_TTL_MS ?? 10_000));

export function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

// ---------- short-lived per-process cache (revocation applies within CACHE_TTL_MS) ----------
type AccountState = { exists: boolean; banned: boolean; tokenVersion: number; role?: string; email?: string };
const accountCache = new Map<string, { at: number; value: AccountState }>();
const sessionCache = new Map<string, { at: number; revoked: boolean }>();

function fresh<T extends { at: number }>(entry: T | undefined): entry is T {
  return !!entry && Date.now() - entry.at < CACHE_TTL_MS;
}

export function invalidateAuthCache(accountId?: string, sid?: string): void {
  if (accountId) {
    accountCache.delete(`user:${accountId}`);
    accountCache.delete(`workshop:${accountId}`);
  }
  if (sid) sessionCache.delete(sid);
  if (!accountId && !sid) {
    accountCache.clear();
    sessionCache.clear();
  }
}

async function loadAccountState(type: AccountType, id: string): Promise<AccountState> {
  const key = `${type}:${id}`;
  const cached = accountCache.get(key);
  if (fresh(cached)) return cached.value;

  let value: AccountState = { exists: false, banned: false, tokenVersion: 0 };
  if (mongoose.Types.ObjectId.isValid(id)) {
    const Model: any = type === "workshop" ? Workshop : User;
    const doc = await Model.findById(id).select("banned tokenVersion role email").lean();
    if (doc) {
      value = {
        exists: true,
        banned: doc.banned === true,
        tokenVersion: Number(doc.tokenVersion ?? 0),
        role: type === "user" ? doc.role || "client" : undefined,
        email: doc.email,
      };
    }
  }
  accountCache.set(key, { at: Date.now(), value });
  return value;
}

async function isSessionRevoked(sid: string): Promise<boolean> {
  const cached = sessionCache.get(sid);
  if (fresh(cached)) return cached.revoked;
  const s: any = await Session.findOne({ sid }).select("revokedAt refreshExpiresAt").lean();
  const revoked = !s || !!s.revokedAt || new Date(s.refreshExpiresAt) < new Date();
  sessionCache.set(sid, { at: Date.now(), revoked });
  return revoked;
}

export function signAccessToken(p: {
  id: string;
  email: string;
  type: AccountType;
  role: string | null;
  tokenVersion: number;
  sid: string;
}): string {
  return jwt.sign(
    { id: p.id, email: p.email, type: p.type, role: p.role, tv: p.tokenVersion, sid: p.sid },
    AppConfig.JwtSecret,
    { expiresIn: ACCESS_TTL as any, algorithm: "HS256" }
  );
}

/** Verify signature/expiry AND live account/session state. Throws AuthError. */
export async function verifyAccessToken(token: string): Promise<AuthPrincipal> {
  let decoded: any;
  try {
    decoded = jwt.verify(token, AppConfig.JwtSecret, { algorithms: ["HS256"] });
  } catch (err: any) {
    if (err?.name === "TokenExpiredError") throw new AuthError(401, "Token expiré", "token_expired");
    throw new AuthError(401, "Token invalide ou expiré", "token_invalid");
  }
  if (!decoded || typeof decoded !== "object" || typeof decoded.id !== "string") {
    throw new AuthError(401, "Token invalide ou expiré", "token_invalid");
  }
  // Password-reset tokens etc. must never be accepted as access tokens.
  if (decoded.purpose) throw new AuthError(401, "Token invalide ou expiré", "token_invalid");

  const type: AccountType = decoded.type === "workshop" ? "workshop" : "user";
  const state = await loadAccountState(type, decoded.id);
  if (!state.exists) throw new AuthError(401, "Compte introuvable", "account_missing");
  if (state.banned) throw new AuthError(403, "Ce compte a été suspendu.", "account_banned");
  if (Number(decoded.tv ?? 0) !== state.tokenVersion) {
    throw new AuthError(401, "Session expirée. Veuillez vous reconnecter.", "token_revoked");
  }
  if (decoded.sid) {
    if (await isSessionRevoked(String(decoded.sid))) {
      throw new AuthError(401, "Session expirée. Veuillez vous reconnecter.", "session_revoked");
    }
  }
  // Role comes from the database, not the token: a demoted admin loses rights immediately.
  return {
    id: decoded.id,
    email: state.email ?? decoded.email,
    type,
    role: type === "user" ? state.role : undefined,
    sid: decoded.sid ? String(decoded.sid) : undefined,
  };
}

/** Create a session and return the token pair. */
export async function issueSession(
  account: { _id: any; email: string; role?: string | null; tokenVersion?: number },
  type: AccountType,
  meta: { userAgent?: string; ip?: string } = {}
): Promise<{ token: string; refreshToken: string; sid: string; refreshExpiresAt: Date }> {
  const sid = crypto.randomUUID();
  const refreshToken = crypto.randomBytes(48).toString("base64url");
  const refreshExpiresAt = new Date(Date.now() + REFRESH_TTL_DAYS * 86_400_000);
  await Session.create({
    sid,
    accountId: account._id,
    accountType: type,
    refreshHash: sha256(refreshToken),
    refreshExpiresAt,
    userAgent: meta.userAgent?.slice(0, 300) ?? null,
    ip: meta.ip?.slice(0, 64) ?? null,
  });
  const token = signAccessToken({
    id: account._id.toString(),
    email: account.email,
    type,
    role: type === "user" ? account.role || "client" : null,
    tokenVersion: Number(account.tokenVersion ?? 0),
    sid,
  });
  return { token, refreshToken, sid, refreshExpiresAt };
}

/** Rotate a refresh token. Throws AuthError when invalid; revokes the session on reuse. */
export async function rotateRefreshToken(
  refreshToken: string
): Promise<{ token: string; refreshToken: string; refreshExpiresAt: Date }> {
  if (typeof refreshToken !== "string" || refreshToken.length < 32 || refreshToken.length > 200) {
    throw new AuthError(401, "Session invalide", "refresh_invalid");
  }
  const hash = sha256(refreshToken);
  const now = new Date();

  const newRefresh = crypto.randomBytes(48).toString("base64url");
  const newHash = sha256(newRefresh);
  const refreshExpiresAt = new Date(Date.now() + REFRESH_TTL_DAYS * 86_400_000);

  // Atomic rotation: only one concurrent request can consume a given refresh token.
  const session: any = await Session.findOneAndUpdate(
    { refreshHash: hash, revokedAt: null, refreshExpiresAt: { $gt: now } },
    { $set: { refreshHash: newHash, prevRefreshHash: hash, refreshExpiresAt, lastUsedAt: now } },
    { new: true }
  ).lean();

  if (!session) {
    const reused: any = await Session.findOne({ prevRefreshHash: hash, revokedAt: null }).lean();
    if (reused) {
      await revokeSession(reused.sid, "refresh_reuse");
    }
    throw new AuthError(401, "Session expirée. Veuillez vous reconnecter.", "refresh_invalid");
  }

  const type: AccountType = session.accountType;
  const Model: any = type === "workshop" ? Workshop : User;
  const account: any = await Model.findById(session.accountId).select("email role banned tokenVersion").lean();
  if (!account || account.banned) {
    await revokeSession(session.sid, account ? "banned" : "account_missing");
    throw new AuthError(account ? 403 : 401, "Session invalide", "refresh_invalid");
  }
  const token = signAccessToken({
    id: account._id.toString(),
    email: account.email,
    type,
    role: type === "user" ? account.role || "client" : null,
    tokenVersion: Number(account.tokenVersion ?? 0),
    sid: session.sid,
  });
  return { token, refreshToken: newRefresh, refreshExpiresAt };
}

export async function revokeSession(sid: string, reason = "logout"): Promise<void> {
  await Session.updateOne({ sid, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: reason } });
  invalidateAuthCache(undefined, sid);
}

/** Invalidate every token of an account (password change/reset, ban, logout-all). */
export async function revokeAllSessions(accountId: string, type: AccountType, reason: string): Promise<void> {
  const Model: any = type === "workshop" ? Workshop : User;
  await Model.updateOne({ _id: accountId }, { $inc: { tokenVersion: 1 } });
  await Session.updateMany(
    { accountId, accountType: type, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedReason: reason } }
  );
  invalidateAuthCache(accountId);
}

/** Extract a bearer token from an Authorization header value. */
export function bearerFrom(header: unknown): string | null {
  if (typeof header !== "string") return null;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : null;
}
