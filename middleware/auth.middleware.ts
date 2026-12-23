import type { Request, Response, NextFunction } from "express";
import { AuthError, bearerFrom, verifyAccessToken } from "../services/authTokens";

// Extend Express Request to include user data
declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        email: string;
        type: string;
        role?: string;
        sid?: string;
      };
    }
  }
}

/**
 * Verify the bearer access token AND the live session state (H2):
 * account exists, not banned, token version current, session not revoked.
 *
 * Only the Authorization header is accepted. Cookies are deliberately ignored so a
 * cross-site request can never be authenticated by an ambient cookie (CSRF).
 */
export const authenticateToken = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const token = bearerFrom(req.headers.authorization);
  if (!token) {
    res.status(401).json({ ok: false, message: "Token d'authentification manquant" });
    return;
  }
  try {
    const principal = await verifyAccessToken(token);
    req.user = {
      id: principal.id,
      email: principal.email,
      type: principal.type,
      role: principal.role,
      sid: principal.sid,
    };
    next();
  } catch (error) {
    if (error instanceof AuthError) {
      res.status(error.status).json({ ok: false, message: error.message, code: error.code });
      return;
    }
    req.logger?.error?.({ error, msg: "Auth middleware failure" });
    res.status(500).json({ ok: false, message: "Erreur lors de la vérification du token" });
  }
};

/**
 * Like authenticateToken, but lets anonymous requests through (req.user stays undefined).
 * An invalid token is still rejected.
 */
export const optionalAuth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!bearerFrom(req.headers.authorization)) {
    next();
    return;
  }
  await authenticateToken(req, res, next);
};

/**
 * Middleware to check if user is admin
 */
export const requireAdmin = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.user) {
    res.status(401).json({ ok: false, message: "Authentification requise" });
    return;
  }
  if (req.user.type !== "user" || req.user.role !== "admin") {
    res.status(403).json({ ok: false, message: "Accès refusé. Droits administrateur requis." });
    return;
  }
  next();
};

/**
 * Middleware to check if user is seller (client)
 */
export const requireSeller = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.user) {
    res.status(401).json({ ok: false, message: "Authentification requise" });
    return;
  }
  if (req.user.type !== "user" || req.user.role === "admin") {
    res.status(403).json({ ok: false, message: "Accès refusé. Compte vendeur requis." });
    return;
  }
  next();
};

/**
 * Middleware to check if user is workshop
 */
export const requireWorkshop = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.user) {
    res.status(401).json({ ok: false, message: "Authentification requise" });
    return;
  }
  if (req.user.type !== "workshop") {
    res.status(403).json({ ok: false, message: "Accès refusé. Compte atelier requis." });
    return;
  }
  next();
};
