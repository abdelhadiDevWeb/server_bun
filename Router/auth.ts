import { Router } from "express";
import type { Request, Response } from "express";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import Joi from "joi";

import { User } from "../Models/User";
import { Workshop } from "../Models/Workshop";
import { EmailVerification } from "../Models/EmailVerification";
import { Notification } from "../Models/Notification";
import { TypeAbonnement } from "../Models/TypeAbonnement";
import { ClientAbonnement } from "../Models/ClientAbonnement";
import { sendVerificationEmail, sendPasswordResetEmail } from "../services/emailService";
import { AppConfig } from "../config/app.config";
import { validate, validationSchemas } from "../middleware/validation.middleware";
import { 
  authRateLimiter, 
  progressiveAuthRateLimiter,
  emailVerificationRateLimiter,
  resendVerificationRateLimiter,
  passwordResetRequestLimiter,
  passwordResetVerifyLimiter,
  passwordResetSubmitLimiter,
  sanitizeInput 
} from "../middleware/enhancedSecurity.middleware";
import { authenticateToken, optionalAuth } from "../middleware/auth.middleware";
import mongoose from "mongoose";
import { createVerificationCode, consumeVerificationCode, verifyFailureMessage } from "../services/verificationCodes";
import { issueSession, rotateRefreshToken, revokeSession, revokeAllSessions, AuthError, type AccountType } from "../services/authTokens";
import { logUserAction, logSecurityEvent } from "../utils/logger";

const STARTER_PLAN_NAME = "Starter Plan";

type StarterPlanInfo = {
  name: string;
  price: number;
  time: number;
  isFree: boolean;
};

async function tryAssignStarterPlan(
  normalizedEmailLower: string,
  accountType: "user" | "workshop"
): Promise<{
  starterPlanAssigned: boolean;
  starterPlan: StarterPlanInfo | null;
  starterPlanBlocked: boolean;
  accountActivated: boolean;
}> {
  const starterPlanActive = await TypeAbonnement.findOne({
    name: STARTER_PLAN_NAME,
    status: "actif",
  });
  const starterPlanBlocked = await TypeAbonnement.findOne({
    name: STARTER_PLAN_NAME,
    status: "block",
  });

  const clientType = accountType === "user" ? "User" : "Workshop";
  const clientDoc =
    accountType === "user"
      ? await User.findOne({ email: normalizedEmailLower })
      : await Workshop.findOne({ email: normalizedEmailLower });

  if (!clientDoc) {
    return {
      starterPlanAssigned: false,
      starterPlan: null,
      starterPlanBlocked: !!starterPlanBlocked,
      accountActivated: false,
    };
  }

  if (!starterPlanActive) {
    return {
      starterPlanAssigned: false,
      starterPlan: null,
      starterPlanBlocked: !!starterPlanBlocked,
      accountActivated: false,
    };
  }

  const now = new Date();
  const existingActive = await ClientAbonnement.findOne({
    client: clientDoc._id,
    clientType,
    date_end: { $gte: now },
  }).lean();

  if (existingActive) {
    if (clientType === "User") {
      await User.updateOne({ _id: clientDoc._id }, { status: true });
    } else {
      await Workshop.updateOne({ _id: clientDoc._id }, { status: true });
    }
    const linkedPlan = await TypeAbonnement.findById(
      existingActive.type_abonnement
    ).lean();
    return {
      starterPlanAssigned: true,
      starterPlan: linkedPlan
        ? {
            name: linkedPlan.name,
            price: linkedPlan.price,
            time: linkedPlan.time,
            isFree: linkedPlan.price === 0,
          }
        : {
            name: STARTER_PLAN_NAME,
            price: starterPlanActive.price,
            time: starterPlanActive.time,
            isFree: starterPlanActive.price === 0,
          },
      starterPlanBlocked: false,
      accountActivated: true,
    };
  }

  const dateStart = new Date();
  const dateEnd = new Date();
  dateEnd.setDate(dateEnd.getDate() + starterPlanActive.time);

  await ClientAbonnement.create({
    type_abonnement: starterPlanActive._id,
    client: clientDoc._id,
    clientType,
    date_start: dateStart,
    date_end: dateEnd,
    price: starterPlanActive.price,
  });

  if (clientType === "User") {
    await User.updateOne({ _id: clientDoc._id }, { status: true });
  } else {
    await Workshop.updateOne({ _id: clientDoc._id }, { status: true });
  }

  return {
    starterPlanAssigned: true,
    starterPlan: {
      name: starterPlanActive.name,
      price: starterPlanActive.price,
      time: starterPlanActive.time,
      isFree: starterPlanActive.price === 0,
    },
    starterPlanBlocked: false,
    accountActivated: true,
  };
}
import { sendPushNotification } from "../services/pushNotificationService";

const router = Router();

/** Dev-only convenience: expose a code in the API response ONLY with NODE_ENV=development. */
const exposeCodeInResponse = process.env.NODE_ENV === "development";

/** Equalise login timing when the account does not exist (prevents email enumeration by timing). */
const DUMMY_BCRYPT_HASH = bcrypt.hashSync("carsure-timing-equaliser", 10);

const PASSWORD_RESET_JWT_SECRET = `${AppConfig.JwtSecret}_password_reset`;

// Helper function to notify all admins
// Creates a Notification record per admin and emits Socket.IO to each admin room.
const notifyAllAdmins = async (senderId: string, message: string, type: string = 'new_register') => {
  try {
    // Get all admins
    const admins = await User.find({ role: 'admin', status: true }).select('_id').lean();
    
    if (admins.length === 0) {
      console.log('No active admins to notify');
      return;
    }

    // Get Socket.IO instance
    const io = (global as any).io;
    
    // Create notifications for all admins
    const notifications = await Promise.all(
      admins.map(async (admin: any) => {
        const notification = await Notification.create({
          id_sender: senderId,
          id_receiver: admin._id,
          message,
          type,
          is_read: false,
        });

        // Send notification via Socket.IO to admin room
        if (io) {
          io.to(`admin_${admin._id.toString()}`).emit('new_notification', {
            id: notification._id.toString(),
            id_sender: senderId,
            message,
            type,
            is_read: false,
            createdAt: notification.createdAt,
          });
        }

        // Push when admin app is in background or killed (same as chat / RDV flows)
        const pushTitle =
          type === "new_register" ? "Nouvelle inscription" : "CarSure";
        await sendPushNotification(admin._id, pushTitle, message, {
          notificationId: notification._id.toString(),
          type,
          senderId: senderId,
        });

        return notification;
      })
    );

    // Also broadcast a lightweight event to all connected admins.
    // Each admin dashboard can refetch unread notifications (including those created for other admins).
    if (io) {
      io.to('admins').emit('admin_notifications_updated', {
        type,
        message,
        createdAt: new Date().toISOString(),
      });
    }

    console.log(`✅ Notified ${notifications.length} admins about: ${message}`);
  } catch (error: any) {
    console.error('Error notifying admins:', error);
  }
};

router.post("/register/user", authRateLimiter, validate(validationSchemas.registerUser), async (req: Request, res: Response) => {
  try {
    // Body is already validated and sanitized by Joi middleware
    const { firstName, lastName, email, phone, password } = req.body;

    // Check if email already exists in User table
    const normalizedEmail = email.toLowerCase().trim();
    
    const existingEmailUser = await User.findOne({ email: normalizedEmail }).lean();
    if (existingEmailUser) {
      return res.status(409).json({ 
        ok: false, 
        message: "Cet email est déjà utilisé par un compte client. Veuillez utiliser un autre email ou vous connecter." 
      });
    }

    // Check if email already exists in Workshop table
    const existingEmailWorkshop = await Workshop.findOne({ email: normalizedEmail }).lean();
    if (existingEmailWorkshop) {
      return res.status(409).json({ 
        ok: false, 
        message: "Cet email est déjà utilisé par un compte atelier. Veuillez utiliser un autre email ou vous connecter." 
      });
    }

    // Check if phone already exists in User table
    const existingPhoneUser = await User.findOne({ phone: phone.trim() }).lean();
    if (existingPhoneUser) {
      return res.status(409).json({ 
        ok: false, 
        message: "Ce numéro de téléphone est déjà utilisé. Veuillez utiliser un autre numéro." 
      });
    }

    // Check if phone already exists in Workshop table
    const existingPhoneWorkshop = await Workshop.findOne({ phone: phone.trim() }).lean();
    if (existingPhoneWorkshop) {
      return res.status(409).json({ 
        ok: false, 
        message: "Ce numéro de téléphone est déjà utilisé. Veuillez utiliser un autre numéro." 
      });
    }

    const hashed = await bcrypt.hash(String(password), 10);
    const user = await User.create({
      firstName,
      lastName,
      email: email.toLowerCase(),
      phone,
      password: hashed,
      role: 'client', // Set role to 'client' for regular user registration
      // status/verfie default false
    });

    // Generate and send verification code (never logged)
    const cleanCode = await createVerificationCode(email, "user", "email_verification");
    let verificationEmailSent = false;
    try {
      verificationEmailSent = await sendVerificationEmail(email, cleanCode);
      if (!verificationEmailSent) console.error("[register/user] verification email could not be sent");
    } catch (e) {
      console.error("sendVerificationEmail failed:", (e as Error)?.message);
    }

    void notifyAllAdmins(
      user._id.toString(),
      `Un nouveau client s'est inscrit: ${firstName} ${lastName} (${email})`
    ).catch((e) => {
      console.error("Background notifyAllAdmins failed:", e);
    });

    return res.status(201).json({
      ok: true,
      user: user.toJSON(),
      verificationEmailSent,
      message: verificationEmailSent
        ? "Compte créé. Vérifiez votre email pour le code de confirmation."
        : "Compte créé mais l'email de confirmation n'a pas pu être envoyé. Utilisez « Renvoyer le code » depuis la page de connexion.",
    });
  } catch (err: any) {
    return res.status(500).json({ ok: false, message: "Server error" });
  }
});

router.post("/register/workshop", authRateLimiter, validate(validationSchemas.registerWorkshop), async (req: Request, res: Response) => {
  try {
    // Body is already validated and sanitized by Joi middleware
    const {
      name,
      email,
      adr,
      phone,
      type,
      password,
      locationLat,
      locationLng,
      locationFormattedAddress,
      googlePlaceId,
      locationCity,
      locationRegion,
      locationPostalCode,
      locationCountry,
      locationNeighborhood,
      locationStreetLine,
    } = req.body;

    if (!name || !email || !adr || !phone || !password) {
      return res.status(400).json({
        ok: false,
        message: "Missing fields: name, email, adr, phone, password",
      });
    }

    // Check if email already exists in Workshop table
    const normalizedEmail = email.toLowerCase().trim();
    
    const existingEmailWorkshop = await Workshop.findOne({ email: normalizedEmail }).lean();
    if (existingEmailWorkshop) {
      return res.status(409).json({ 
        ok: false, 
        message: "Cet email est déjà utilisé par un compte atelier. Veuillez utiliser un autre email ou vous connecter." 
      });
    }

    // Check if email already exists in User table
    const existingEmailUser = await User.findOne({ email: normalizedEmail }).lean();
    if (existingEmailUser) {
      return res.status(409).json({ 
        ok: false, 
        message: "Cet email est déjà utilisé par un compte client. Veuillez utiliser un autre email ou vous connecter." 
      });
    }

    // Check if phone already exists in Workshop table
    const existingPhoneWorkshop = await Workshop.findOne({ phone: phone.trim() }).lean();
    if (existingPhoneWorkshop) {
      return res.status(409).json({ 
        ok: false, 
        message: "Ce numéro de téléphone est déjà utilisé. Veuillez utiliser un autre numéro." 
      });
    }

    // Check if phone already exists in User table
    const existingPhoneUser = await User.findOne({ phone: phone.trim() }).lean();
    if (existingPhoneUser) {
      return res.status(409).json({ 
        ok: false, 
        message: "Ce numéro de téléphone est déjà utilisé. Veuillez utiliser un autre numéro." 
      });
    }

    const hashed = await bcrypt.hash(String(password), 10);
    const workshop = await Workshop.create({
      name,
      email: email.toLowerCase(),
      adr,
      phone,
      type,
      password: hashed,
      locationLat,
      locationLng,
      locationFormattedAddress: locationFormattedAddress ?? null,
      googlePlaceId: googlePlaceId ?? null,
      locationCity: locationCity ?? null,
      locationRegion: locationRegion ?? null,
      locationPostalCode: locationPostalCode ?? null,
      locationCountry: locationCountry ?? null,
      locationNeighborhood: locationNeighborhood ?? null,
      locationStreetLine: locationStreetLine ?? null,
      // Never trust defaults for security flags: email must be verified, badge granted by an admin.
      status: false,
      verfie: false,
      certifie: false,
    });

    // Generate and send verification code (never logged)
    const cleanCode = await createVerificationCode(email, "workshop", "email_verification");
    let verificationEmailSent = false;
    try {
      verificationEmailSent = await sendVerificationEmail(email, cleanCode);
      if (!verificationEmailSent) console.error("[register/workshop] verification email could not be sent");
    } catch (e) {
      console.error("sendVerificationEmail failed:", (e as Error)?.message);
    }

    void notifyAllAdmins(
      workshop._id.toString(),
      `Un nouvel atelier s'est inscrit: ${name} (${email})`
    ).catch((e) => {
      console.error("Background notifyAllAdmins failed:", e);
    });

    return res.status(201).json({
      ok: true,
      workshop: workshop.toJSON(),
      verificationEmailSent,
      message: verificationEmailSent
        ? "Compte créé. Vérifiez votre email pour le code de confirmation."
        : "Compte créé mais l'email de confirmation n'a pas pu être envoyé. Utilisez « Renvoyer le code » depuis la page de connexion.",
    });
  } catch (err: any) {
    return res.status(500).json({ ok: false, message: "Server error" });
  }
});

// Verify email endpoint
router.post("/verify-email", emailVerificationRateLimiter, validate(validationSchemas.verifyEmail), async (req: Request, res: Response) => {
  try {
    // Body is already validated and sanitized by Joi middleware
    const { email, code, type } = req.body;

    if (!email || !code || !type) {
      return res.status(400).json({
        ok: false,
        message: "Missing fields: email, code, type",
      });
    }

    const normalizedEmail = String(email).toLowerCase().trim();
    const result = await consumeVerificationCode(normalizedEmail, "email_verification", code);
    if (!result.ok) {
      return res.status(400).json({ ok: false, message: verifyFailureMessage(result.reason) });
    }
    const normalizedType = result.type;
    const normalizedEmailLower = normalizedEmail;
    if (normalizedType === "user") {
      await User.updateOne({ email: normalizedEmailLower }, { verfie: true });
    } else {
      await Workshop.updateOne({ email: normalizedEmailLower }, { verfie: true });
    }

    let starterResult = {
      starterPlanAssigned: false,
      starterPlan: null as StarterPlanInfo | null,
      starterPlanBlocked: false,
      accountActivated: false,
    };
    try {
      starterResult = await tryAssignStarterPlan(
        normalizedEmailLower,
        normalizedType === "user" ? "user" : "workshop"
      );
    } catch (starterErr: any) {
      console.error("Error auto-assigning Starter Plan:", starterErr);
    }

    return res.status(200).json({
      ok: true,
      message: "Email vérifié avec succès!",
      starterPlanAssigned: starterResult.starterPlanAssigned,
      starterPlan: starterResult.starterPlan,
      starterPlanBlocked: starterResult.starterPlanBlocked,
      accountActivated: starterResult.accountActivated,
      needsActivation: !starterResult.accountActivated,
    });
  } catch (err: any) {
    console.error("❌ Error verifying email:", err);
    return res.status(500).json({ ok: false, message: "Server error" });
  }
});

// Resend email verification code (unverified accounts only)
router.post(
  "/resend-verification",
  sanitizeInput,
  resendVerificationRateLimiter,
  validate(validationSchemas.resendVerification),
  async (req: Request, res: Response) => {
    try {
      const { email } = req.body;
      const normalizedEmail = email.toLowerCase().trim();

      let account = await User.findOne({ email: normalizedEmail }).lean();
      let accType: "user" | "workshop" = "user";

      if (!account) {
        const w = await Workshop.findOne({ email: normalizedEmail }).lean();
        if (!w) {
          return res.status(200).json({ ok: true, sent: false });
        }
        account = w;
        accType = "workshop";
      }

      if (account.verfie) {
        return res.status(400).json({
          ok: false,
          alreadyVerified: true,
          message: "Cet email est déjà vérifié.",
        });
      }

      const cleanCode = await createVerificationCode(normalizedEmail, accType, "email_verification");
      const emailSent = await sendVerificationEmail(normalizedEmail, cleanCode);

      return res.status(200).json({
        ok: true,
        sent: emailSent,
        ...(exposeCodeInResponse && !emailSent
          ? { verificationCode: cleanCode }
          : {}),
      });
    } catch (err: any) {
      console.error("Resend verification error:", err);
      return res
        .status(500)
        .json({ ok: false, message: "Server error" });
    }
  }
);

router.post(
  "/forgot-password/request",
  sanitizeInput,
  passwordResetRequestLimiter,
  validate(validationSchemas.forgotPasswordRequest),
  async (req: Request, res: Response) => {
    try {
      const { email } = req.body;
      const normalizedEmail = email.toLowerCase().trim();

      const userAccount = await User.findOne({ email: normalizedEmail }).lean();
      const workshopAccount = !userAccount
        ? await Workshop.findOne({ email: normalizedEmail }).lean()
        : null;

      // Same answer whether or not the account exists (no account enumeration).
      const genericResponse = {
        ok: true,
        message: "Si un compte existe pour cet email, un code de réinitialisation a été envoyé.",
      };
      if (!userAccount && !workshopAccount) {
        return res.status(200).json(genericResponse);
      }

      const accountType: "user" | "workshop" = userAccount ? "user" : "workshop";
      const cleanCode = await createVerificationCode(normalizedEmail, accountType, "password_reset");
      const sent = await sendPasswordResetEmail(normalizedEmail, cleanCode);
      if (!sent) {
        console.error("[forgot-password] reset email could not be sent");
      }
      return res.status(200).json(genericResponse);
    } catch (err: any) {
      console.error("Forgot password request error:", err);
      return res.status(500).json({
        ok: false,
        message: "Server error",
      });
    }
  }
);

router.post(
  "/forgot-password/verify-code",
  sanitizeInput,
  passwordResetVerifyLimiter,
  validate(validationSchemas.forgotPasswordVerifyCode),
  async (req: Request, res: Response) => {
    try {
      const { email, code } = req.body;
      const normalizedEmail = String(email).toLowerCase().trim();
      // The account type comes from the stored code, never from the client.
      const result = await consumeVerificationCode(normalizedEmail, "password_reset", code);
      if (!result.ok) {
        return res.status(400).json({ ok: false, message: verifyFailureMessage(result.reason) });
      }
      const type = result.type;
      const Model: any = type === "workshop" ? Workshop : User;
      const account: any = await Model.findOne({ email: normalizedEmail }).select("tokenVersion").lean();
      if (!account) {
        return res.status(400).json({ ok: false, message: verifyFailureMessage("invalid") });
      }

      // Bound to the current token version → single use (the reset bumps the version).
      const resetToken = jwt.sign(
        {
          email: normalizedEmail,
          type,
          purpose: "password_reset",
          tv: Number(account.tokenVersion ?? 0),
        },
        PASSWORD_RESET_JWT_SECRET,
        { expiresIn: "15m", algorithm: "HS256" }
      );

      return res.status(200).json({
        ok: true,
        resetToken,
        message: "Code vérifié avec succès.",
      });
    } catch (err: any) {
      console.error("Forgot password verify code error:", err);
      return res.status(500).json({
        ok: false,
        message: "Server error",
      });
    }
  }
);

router.post(
  "/forgot-password/reset",
  sanitizeInput,
  passwordResetSubmitLimiter,
  validate(validationSchemas.forgotPasswordReset),
  async (req: Request, res: Response) => {
    try {
      const { resetToken, newPassword } = req.body;

      const payload = jwt.verify(resetToken, PASSWORD_RESET_JWT_SECRET, { algorithms: ["HS256"] }) as {
        email?: string;
        type?: "user" | "workshop";
        purpose?: string;
        tv?: number;
      };

      if (!payload?.email || !payload?.type || payload.purpose !== "password_reset") {
        return res.status(401).json({
          ok: false,
          message: "Token de réinitialisation invalide.",
        });
      }

      const hashedPassword = await bcrypt.hash(String(newPassword), 12);
      const ResetModel: any = payload.type === "workshop" ? Workshop : User;
      const target: any = await ResetModel.findOne({ email: payload.email.toLowerCase().trim() })
        .select("_id tokenVersion")
        .lean();
      if (!target || Number(target.tokenVersion ?? 0) !== Number(payload.tv ?? 0)) {
        return res.status(401).json({ ok: false, message: "Session expirée. Recommencez la réinitialisation." });
      }
      // Atomic: only succeeds if the version is still the one the token was issued for.
      const updated = await ResetModel.updateOne(
        target.tokenVersion === undefined || target.tokenVersion === null
          ? { _id: target._id, tokenVersion: { $in: [0, null] } }
          : { _id: target._id, tokenVersion: target.tokenVersion },
        { $set: { password: hashedPassword } }
      );
      if (!updated.modifiedCount) {
        return res.status(401).json({ ok: false, message: "Session expirée. Recommencez la réinitialisation." });
      }
      // Invalidate every existing session and this reset token.
      await revokeAllSessions(target._id.toString(), payload.type, "password_reset");
      await EmailVerification.deleteMany({
        email: payload.email.toLowerCase().trim(),
        type: payload.type,
        purpose: "password_reset",
      });

      return res.status(200).json({
        ok: true,
        message: "Mot de passe réinitialisé avec succès.",
      });
    } catch (err: any) {
      if (err?.name === "TokenExpiredError" || err?.name === "JsonWebTokenError") {
        return res.status(401).json({
          ok: false,
          message: "Session expirée. Recommencez la réinitialisation.",
        });
      }
      console.error("Forgot password reset error:", err);
      return res.status(500).json({
        ok: false,
        message: "Server error",
      });
    }
  }
);

// Login endpoint
router.post("/login", 
  sanitizeInput,
  authRateLimiter,
  progressiveAuthRateLimiter,
  validate(validationSchemas.login), 
  async (req: Request, res: Response) => {
  try {
    // Body is already validated and sanitized by Joi middleware
    const { email, password } = req.body;
    
    // Log login attempt
    logUserAction(
      email,
      'login_attempt',
      'authentication',
      {
        ip: req.ip,
        userAgent: req.headers['user-agent'],
      },
      req.logger
    );

    // Try to find user first
    let user = await User.findOne({ email: email.toLowerCase().trim() }).lean();
    let userType = "user";

    // If not found, try workshop
    if (!user) {
      user = await Workshop.findOne({ email: email.toLowerCase().trim() }).lean();
      userType = "workshop";
    }

    if (!user) {
      await bcrypt.compare(String(password), DUMMY_BCRYPT_HASH); // equal timing
      // Log failed login attempt
      logSecurityEvent(
        'login_failed_user_not_found',
        undefined,
        req.ip,
        req.headers['user-agent'] as string,
        {
          email,
          reason: 'user_not_found',
        },
        req.logger
      );
      
      return res.status(401).json({
        ok: false,
        message: "Email ou mot de passe incorrect",
      });
    }

    // Verify password
    const passwordMatch = await bcrypt.compare(String(password), user.password);
    if (!passwordMatch) {
      // Log failed login attempt
      logSecurityEvent(
        'login_failed_wrong_password',
        (user as any)._id?.toString(),
        req.ip,
        req.headers['user-agent'] as string,
        {
          email,
          reason: 'wrong_password',
        },
        req.logger
      );
      
      return res.status(401).json({
        ok: false,
        message: "Email ou mot de passe incorrect",
      });
    }

    // If email is not verified yet, send a fresh verification code and require confirmation.
    // We return needsVerification so frontend can open confirmation modal.
    if (!user.verfie) {
      let verificationEmailSent = false;
      let cleanLoginCodeForDev: string | undefined;
      try {
        const normalizedEmail = user.email.toLowerCase().trim();
        const verificationType = userType === "workshop" ? "workshop" : "user";
        const cleanLoginCode = await createVerificationCode(normalizedEmail, verificationType, "email_verification");
        cleanLoginCodeForDev = cleanLoginCode;
        verificationEmailSent = await sendVerificationEmail(normalizedEmail, cleanLoginCode);
        if (!verificationEmailSent) {
          console.error("[login] verification email could not be sent");
        }
      } catch (verificationEmailErr: any) {
        console.error("Error while resending login verification code:", verificationEmailErr);
      }

      return res.status(403).json({
        ok: false,
        needsVerification: true,
        verificationEmailSent,
        accountType: userType,
        email: user.email,
        message: verificationEmailSent
          ? "Votre email n'est pas encore vérifié. Un code de confirmation a été envoyé."
          : "Votre email n'est pas encore vérifié. L'envoi du code a échoué — vérifiez la configuration email du serveur ou réessayez.",
        ...(exposeCodeInResponse && !verificationEmailSent && cleanLoginCodeForDev
          ? { verificationCode: cleanLoginCodeForDev }
          : {}),
      });
    }

    if ((user as any).banned === true) {
      return res.status(403).json({ ok: false, banned: true, message: "Ce compte a été suspendu." });
    }

    // Check if account is activated by admin (status)
    // For admin role, status check might be different, but we still check it
    if (!user.status) {
      return res.status(403).json({
        ok: false,
        message: "Votre email est confirmé, mais vous n'avez pas d'abonnement actif. Veuillez contacter l'administrateur.",
        needsActivation: true,
        status: false,
      });
    }

    // Get user role (for User table) or default to null for Workshop
    const userRole = userType === "user" ? (user as any).role || "client" : null;

    // Generate JWT token
    // When using .lean(), virtuals are not available, so use _id directly
    const userId = (user as any)._id?.toString();
    
    if (!userId) {
      console.error("❌ Login - No user ID found");
      return res.status(500).json({
        ok: false,
        message: "Erreur lors de la génération du token",
      });
    }
    
    // Server-side session + rotating refresh token (H2). `token` keeps its old shape.
    const { token, refreshToken, refreshExpiresAt } = await issueSession(user as any, userType as AccountType, {
      userAgent: String(req.headers["user-agent"] || ""),
      ip: req.ip,
    });

    // Log successful login
    logUserAction(
      userId,
      'login_success',
      'authentication',
      {
        userType,
        role: userRole,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
      },
      req.logger
    );

    // Remove secrets from response
    const { password: _, tokenVersion: _tv, pushToken: _pt, deviceId: _di, ...userWithoutPassword } = user as any;

    // For workshops, add workshopType field and set type to "workshop"
    let userResponse = userWithoutPassword;
    if (userType === "workshop") {
      userResponse = {
        ...userWithoutPassword,
        type: "workshop",
        workshopType: (userWithoutPassword as any).type, // The workshop type (mechanic, paint_vehicle, etc.)
        price_visit_mec: (userWithoutPassword as any).price_visit_mec,
        price_visit_paint: (userWithoutPassword as any).price_visit_paint,
      };
    }

    return res.status(200).json({
      ok: true,
      message: "Connexion réussie",
      token,
      refreshToken,
      refreshExpiresAt,
      user: userResponse,
      type: userType,
      role: userRole, // Include role in response
    });
  } catch (err: any) {
    console.error("Login error:", err?.message);
    return res.status(500).json({ ok: false, message: "Erreur serveur" });
  }
});

// Logout endpoint
// Get current user endpoint
// Get user by ID (public endpoint)
router.get("/user/:id", optionalAuth, async (req: Request, res: Response) => {
  try {
    const userId = String(req.params.id || '').trim();

    if (!userId || userId === '[object Object]') {
      return res.status(400).json({
        ok: false,
        message: "ID utilisateur invalide",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ ok: false, message: "ID utilisateur invalide" });
    }

    const user: any = await User.findById(userId)
      .select("firstName lastName email phone certifie role profileImage createdAt")
      .lean();

    // Admin accounts are never exposed through the public profile endpoint.
    if (!user || user.role === "admin") {
      return res.status(404).json({
        ok: false,
        message: "Utilisateur non trouvé",
      });
    }

    return res.status(200).json({
      ok: true,
      // H1: contact details only for signed-in users (buyers contacting a seller).
      user: {
        _id: user._id?.toString(),
        id: user._id?.toString(),
        firstName: user.firstName,
        lastName: user.lastName,
        certifie: user.certifie,
        profileImage: user.profileImage ?? null,
        createdAt: user.createdAt,
        ...(req.user ? { email: user.email, phone: user.phone } : {}),
      },
    });
  } catch (err: any) {
    console.error("Get user by ID error:", err);
    return res.status(500).json({
      ok: false,
      message: "Erreur serveur",
    });
  }
});

router.get("/me", authenticateToken, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    const userType = req.user?.type;

    if (!userId || !userType) {
      return res.status(401).json({
        ok: false,
        message: "Utilisateur non authentifié",
      });
    }

    // Fetch user data based on type
    if (userType === "user") {
      const user = await User.findById(userId).select("-password").lean();
      if (!user) {
        return res.status(404).json({
          ok: false,
          message: "Utilisateur non trouvé",
        });
      }
      return res.status(200).json({
        ok: true,
        user: {
          _id: user._id,
          firstName: user.firstName,
          lastName: user.lastName,
          email: user.email,
          phone: user.phone,
          status: user.status,
          role: user.role,
          certifie: user.certifie,
          type: "user",
          locationLat: (user as any).locationLat ?? null,
          locationLng: (user as any).locationLng ?? null,
          locationFormattedAddress: (user as any).locationFormattedAddress ?? null,
          locationRegion: (user as any).locationRegion ?? null,
          locationCity: (user as any).locationCity ?? null,
          locationCountry: (user as any).locationCountry ?? null,
          createdAt: user.createdAt ?? null,
        },
      });
    } else if (userType === "workshop") {
      const workshop = await Workshop.findById(userId).select("-password").lean();
      if (!workshop) {
        return res.status(404).json({
          ok: false,
          message: "Atelier non trouvé",
        });
      }
      return res.status(200).json({
        ok: true,
        user: {
          _id: workshop._id,
          name: workshop.name,
          email: workshop.email,
          adr: workshop.adr,
          phone: workshop.phone,
          status: workshop.status,
          type: "workshop",
          workshopType: workshop.type, // Include workshop type (mechanic, paint_vehicle, or mechanic_paint_inspector)
          verfie: workshop.verfie,
          certifie: workshop.certifie,
          price_visit_mec: workshop.price_visit_mec,
          price_visit_paint: workshop.price_visit_paint,
          locationLat: workshop.locationLat ?? null,
          locationLng: workshop.locationLng ?? null,
          locationFormattedAddress: workshop.locationFormattedAddress ?? null,
          googlePlaceId: workshop.googlePlaceId ?? null,
          locationCity: workshop.locationCity ?? null,
          locationRegion: workshop.locationRegion ?? null,
          locationPostalCode: workshop.locationPostalCode ?? null,
          locationCountry: workshop.locationCountry ?? null,
          locationNeighborhood: workshop.locationNeighborhood ?? null,
          locationStreetLine: workshop.locationStreetLine ?? null,
          createdAt: workshop.createdAt ?? null,
        },
      });
    }

    return res.status(400).json({
      ok: false,
      message: "Type d'utilisateur invalide",
    });
  } catch (err: any) {
    console.error("Get user error:", err);
    return res.status(500).json({
      ok: false,
      message: "Erreur serveur",
    });
  }
});

// Update user profile endpoint
const updateProfileSchema = Joi.object({
  firstName: Joi.string()
    .trim()
    .min(2)
    .max(50)
    .pattern(/^[a-zA-ZÀ-ÿ\s'-]+$/)
    .optional()
    .messages({
      "string.min": "Le prénom doit contenir au moins 2 caractères",
      "string.max": "Le prénom ne peut pas dépasser 50 caractères",
      "string.pattern.base": "Le prénom ne peut contenir que des lettres",
    }),
  lastName: Joi.string()
    .trim()
    .min(2)
    .max(50)
    .pattern(/^[a-zA-ZÀ-ÿ\s'-]+$/)
    .optional()
    .messages({
      "string.min": "Le nom doit contenir au moins 2 caractères",
      "string.max": "Le nom ne peut pas dépasser 50 caractères",
      "string.pattern.base": "Le nom ne peut contenir que des lettres",
    }),
  phone: Joi.string()
    .trim()
    .pattern(/^[0-9+\s()-]{8,20}$/)
    .optional()
    .messages({
      "string.pattern.base": "Format de téléphone invalide",
    }),
  // Workshop fields
  name: Joi.string()
    .trim()
    .min(2)
    .max(100)
    .optional()
    .messages({
      "string.min": "Le nom doit contenir au moins 2 caractères",
      "string.max": "Le nom ne peut pas dépasser 100 caractères",
    }),
  adr: Joi.string()
    .trim()
    .max(200)
    .optional()
    .messages({
      "string.max": "L'adresse ne peut pas dépasser 200 caractères",
    }),
  price_visit_mec: Joi.number()
    .min(0)
    .optional()
    .allow(null)
    .messages({
      "number.min": "Le prix de visite mécanique doit être positif ou nul",
      "number.base": "Le prix de visite mécanique doit être un nombre",
    }),
  price_visit_paint: Joi.number()
    .min(0)
    .optional()
    .allow(null)
    .messages({
      "number.min": "Le prix de visite peinture doit être positif ou nul",
      "number.base": "Le prix de visite peinture doit être un nombre",
    }),
  locationLat: Joi.number().min(-90).max(90).optional().allow(null),
  locationLng: Joi.number().min(-180).max(180).optional().allow(null),
  locationFormattedAddress: Joi.string().trim().max(500).optional().allow(null, ""),
  googlePlaceId: Joi.string().trim().max(255).optional().allow(null, ""),
  locationCity: Joi.string().trim().max(120).optional().allow(null, ""),
  locationRegion: Joi.string().trim().max(120).optional().allow(null, ""),
  locationPostalCode: Joi.string().trim().max(32).optional().allow(null, ""),
  locationCountry: Joi.string().trim().max(120).optional().allow(null, ""),
  locationNeighborhood: Joi.string().trim().max(200).optional().allow(null, ""),
  locationStreetLine: Joi.string().trim().max(300).optional().allow(null, ""),
  // Email cannot be changed
});

router.put(
  "/profile",
  authenticateToken,
  validate(updateProfileSchema),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user?.id;
      const userType = req.user?.type;

      if (!userId || !userType) {
        return res.status(401).json({
          ok: false,
          message: "Utilisateur non authentifié",
        });
      }

      if (userType === "user") {
        const user = await User.findById(userId);
        if (!user) {
          return res.status(404).json({
            ok: false,
            message: "Utilisateur non trouvé",
          });
        }

        // Update allowed fields
        if (req.body.firstName) user.firstName = req.body.firstName;
        if (req.body.lastName) user.lastName = req.body.lastName;
        if (req.body.phone) user.phone = req.body.phone;
        if (req.body.locationLat !== undefined) {
          (user as any).locationLat =
            req.body.locationLat === null || req.body.locationLat === ""
              ? null
              : Number(req.body.locationLat);
        }
        if (req.body.locationLng !== undefined) {
          (user as any).locationLng =
            req.body.locationLng === null || req.body.locationLng === ""
              ? null
              : Number(req.body.locationLng);
        }
        if (req.body.locationFormattedAddress !== undefined) {
          (user as any).locationFormattedAddress =
            req.body.locationFormattedAddress === null || req.body.locationFormattedAddress === ""
              ? null
              : String(req.body.locationFormattedAddress).trim();
        }
        if (req.body.locationRegion !== undefined) {
          (user as any).locationRegion =
            req.body.locationRegion === null || req.body.locationRegion === ""
              ? null
              : String(req.body.locationRegion).trim();
        }
        if (req.body.locationCity !== undefined) {
          (user as any).locationCity =
            req.body.locationCity === null || req.body.locationCity === ""
              ? null
              : String(req.body.locationCity).trim();
        }
        if (req.body.locationCountry !== undefined) {
          (user as any).locationCountry =
            req.body.locationCountry === null || req.body.locationCountry === ""
              ? null
              : String(req.body.locationCountry).trim();
        }

        await user.save();

        return res.status(200).json({
          ok: true,
          message: "Profil mis à jour avec succès",
          user: {
            _id: user._id,
            firstName: user.firstName,
            lastName: user.lastName,
            email: user.email,
            phone: user.phone,
            status: user.status,
            role: user.role,
            certifie: user.certifie,
            type: "user",
            locationLat: (user as any).locationLat ?? null,
            locationLng: (user as any).locationLng ?? null,
            locationFormattedAddress: (user as any).locationFormattedAddress ?? null,
            locationRegion: (user as any).locationRegion ?? null,
            locationCity: (user as any).locationCity ?? null,
            locationCountry: (user as any).locationCountry ?? null,
          },
        });
      } else if (userType === "workshop") {
        const workshop = await Workshop.findById(userId);
        if (!workshop) {
          return res.status(404).json({
            ok: false,
            message: "Atelier non trouvé",
          });
        }

        // Update allowed fields for workshop
        if (req.body.name) workshop.name = req.body.name;
        if (req.body.phone) workshop.phone = req.body.phone;
        if (req.body.adr) workshop.adr = req.body.adr;
        if (req.body.price_visit_mec !== undefined) {
          workshop.price_visit_mec = req.body.price_visit_mec === null || req.body.price_visit_mec === '' ? null : Number(req.body.price_visit_mec);
        }
        if (req.body.price_visit_paint !== undefined) {
          workshop.price_visit_paint = req.body.price_visit_paint === null || req.body.price_visit_paint === '' ? null : Number(req.body.price_visit_paint);
        }
        if (req.body.locationLat !== undefined) {
          workshop.locationLat =
            req.body.locationLat === null || req.body.locationLat === "" ? null : Number(req.body.locationLat);
        }
        if (req.body.locationLng !== undefined) {
          workshop.locationLng =
            req.body.locationLng === null || req.body.locationLng === "" ? null : Number(req.body.locationLng);
        }
        if (req.body.locationFormattedAddress !== undefined) {
          workshop.locationFormattedAddress =
            req.body.locationFormattedAddress === null || req.body.locationFormattedAddress === ""
              ? null
              : String(req.body.locationFormattedAddress).trim();
        }
        if (req.body.googlePlaceId !== undefined) {
          workshop.googlePlaceId =
            req.body.googlePlaceId === null || req.body.googlePlaceId === ""
              ? null
              : String(req.body.googlePlaceId).trim();
        }
        if (req.body.locationCity !== undefined) {
          workshop.locationCity =
            req.body.locationCity === null || req.body.locationCity === ""
              ? null
              : String(req.body.locationCity).trim();
        }
        if (req.body.locationRegion !== undefined) {
          workshop.locationRegion =
            req.body.locationRegion === null || req.body.locationRegion === ""
              ? null
              : String(req.body.locationRegion).trim();
        }
        if (req.body.locationPostalCode !== undefined) {
          workshop.locationPostalCode =
            req.body.locationPostalCode === null || req.body.locationPostalCode === ""
              ? null
              : String(req.body.locationPostalCode).trim();
        }
        if (req.body.locationCountry !== undefined) {
          workshop.locationCountry =
            req.body.locationCountry === null || req.body.locationCountry === ""
              ? null
              : String(req.body.locationCountry).trim();
        }
        if (req.body.locationNeighborhood !== undefined) {
          workshop.locationNeighborhood =
            req.body.locationNeighborhood === null || req.body.locationNeighborhood === ""
              ? null
              : String(req.body.locationNeighborhood).trim();
        }
        if (req.body.locationStreetLine !== undefined) {
          workshop.locationStreetLine =
            req.body.locationStreetLine === null || req.body.locationStreetLine === ""
              ? null
              : String(req.body.locationStreetLine).trim();
        }

        await workshop.save();

        return res.status(200).json({
          ok: true,
          message: "Profil mis à jour avec succès",
          user: {
            _id: workshop._id,
            name: workshop.name,
            email: workshop.email,
            adr: workshop.adr,
            phone: workshop.phone,
            status: workshop.status,
            price_visit_mec: workshop.price_visit_mec,
            price_visit_paint: workshop.price_visit_paint,
            locationLat: workshop.locationLat ?? null,
            locationLng: workshop.locationLng ?? null,
            locationFormattedAddress: workshop.locationFormattedAddress ?? null,
            googlePlaceId: workshop.googlePlaceId ?? null,
            locationCity: workshop.locationCity ?? null,
            locationRegion: workshop.locationRegion ?? null,
            locationPostalCode: workshop.locationPostalCode ?? null,
            locationCountry: workshop.locationCountry ?? null,
            locationNeighborhood: workshop.locationNeighborhood ?? null,
            locationStreetLine: workshop.locationStreetLine ?? null,
            certifie: workshop.certifie,
            type: "workshop",
            workshopType: workshop.type,
          },
        });
      }

      return res.status(400).json({
        ok: false,
        message: "Type d'utilisateur invalide",
      });
    } catch (err: any) {
      console.error("Update profile error:", err);
      return res.status(500).json({
        ok: false,
        message: "Erreur serveur",
      });
    }
  }
);

// Change password endpoint
const changePasswordSchema = Joi.object({
  currentPassword: Joi.string().required().messages({
    "any.required": "Le mot de passe actuel est requis",
  }),
  newPassword: Joi.string()
    .min(8)
    .max(128)
    .pattern(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]/)
    .required()
    .messages({
      "string.min": "Le nouveau mot de passe doit contenir au moins 8 caractères",
      "string.max": "Le nouveau mot de passe ne peut pas dépasser 128 caractères",
      "string.pattern.base":
        "Le nouveau mot de passe doit contenir au moins une majuscule, une minuscule, un chiffre et un caractère spécial",
      "any.required": "Le nouveau mot de passe est requis",
    }),
});

router.put(
  "/password",
  authenticateToken,
  validate(changePasswordSchema),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user?.id;
      const userType = req.user?.type;
      const { currentPassword, newPassword } = req.body;

      if (!userId || !userType) {
        return res.status(401).json({
          ok: false,
          message: "Utilisateur non authentifié",
        });
      }

      if (userType === "user") {
        const user = await User.findById(userId);
        if (!user) {
          return res.status(404).json({
            ok: false,
            message: "Utilisateur non trouvé",
          });
        }

        // Verify current password
        const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
        if (!isPasswordValid) {
          return res.status(401).json({
            ok: false,
            message: "Mot de passe actuel incorrect",
          });
        }

        // Hash new password
        const hashedPassword = await bcrypt.hash(newPassword, 12);
        user.password = hashedPassword;
        await user.save();

        // Invalidate every session (other devices included), then give this device a fresh one.
        await revokeAllSessions(userId, "user", "password_change");
        const freshUser = await User.findById(userId).lean();
        const session = await issueSession(freshUser as any, "user", {
          userAgent: String(req.headers["user-agent"] || ""),
          ip: req.ip,
        });

        return res.status(200).json({
          ok: true,
          message: "Mot de passe modifié avec succès",
          token: session.token,
          refreshToken: session.refreshToken,
          refreshExpiresAt: session.refreshExpiresAt,
        });
      } else if (userType === "workshop") {
        const workshop = await Workshop.findById(userId);
        if (!workshop) {
          return res.status(404).json({
            ok: false,
            message: "Atelier non trouvé",
          });
        }

        // Verify current password
        const isPasswordValid = await bcrypt.compare(currentPassword, workshop.password);
        if (!isPasswordValid) {
          return res.status(401).json({
            ok: false,
            message: "Mot de passe actuel incorrect",
          });
        }

        // Hash new password
        const hashedPassword = await bcrypt.hash(newPassword, 12);
        workshop.password = hashedPassword;
        await workshop.save();

        // Invalidate every session (other devices included), then give this device a fresh one.
        await revokeAllSessions(userId, "workshop", "password_change");
        const freshWorkshop = await Workshop.findById(userId).lean();
        const session = await issueSession(freshWorkshop as any, "workshop", {
          userAgent: String(req.headers["user-agent"] || ""),
          ip: req.ip,
        });

        return res.status(200).json({
          ok: true,
          message: "Mot de passe modifié avec succès",
          token: session.token,
          refreshToken: session.refreshToken,
          refreshExpiresAt: session.refreshExpiresAt,
        });
      }

      return res.status(400).json({
        ok: false,
        message: "Type d'utilisateur invalide",
      });
    } catch (err: any) {
      console.error("Change password error:", err);
      return res.status(500).json({
        ok: false,
        message: "Erreur serveur",
      });
    }
  }
);

// Exchange a refresh token for a new token pair (rotation + reuse detection).
router.post("/refresh", authRateLimiter, async (req: Request, res: Response) => {
  try {
    const pair = await rotateRefreshToken(String(req.body?.refreshToken ?? ""));
    return res.status(200).json({ ok: true, ...pair });
  } catch (err: any) {
    if (err instanceof AuthError) {
      return res.status(err.status).json({ ok: false, message: err.message, code: err.code });
    }
    console.error("Refresh error:", err?.message);
    return res.status(500).json({ ok: false, message: "Erreur serveur" });
  }
});

// Log out every device of this account.
router.post("/logout-all", authenticateToken, async (req: Request, res: Response) => {
  try {
    await revokeAllSessions(req.user!.id, req.user!.type as AccountType, "logout_all");
    return res.status(200).json({ ok: true, message: "Déconnecté de tous les appareils" });
  } catch (err: any) {
    console.error("Logout-all error:", err?.message);
    return res.status(500).json({ ok: false, message: "Erreur serveur" });
  }
});

router.post("/logout", authenticateToken, async (req: Request, res: Response) => {
  try {
    // Revoke this session server-side: the token stops working immediately.
    if (req.user?.sid) await revokeSession(req.user.sid, "logout");
    return res.status(200).json({
      ok: true,
      message: "Déconnexion réussie",
    });
  } catch (err: any) {
    console.error("Logout error:", err);
    return res.status(500).json({ ok: false, message: "Erreur serveur" });
  }
});

export default router;

