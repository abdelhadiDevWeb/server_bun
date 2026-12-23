import mongoose, { Schema } from "mongoose";

/**
 * One-time codes for email verification and password reset (H3).
 * The code itself is never stored: only an HMAC (`codeHash`). `code` remains in the
 * schema only so documents written by the previous version still load until they
 * expire (15 min TTL).
 */
const EmailVerificationSchema = new Schema(
  {
    email: { type: String, required: true, index: true, lowercase: true, trim: true },
    codeHash: { type: String, default: null },
    /** @deprecated plain code written by the old implementation — never written now. */
    code: { type: String, default: null, select: false },
    type: { type: String, required: true, enum: ["user", "workshop"] },
    purpose: {
      type: String,
      required: true,
      enum: ["email_verification", "password_reset"],
      default: "email_verification",
      index: true,
    },
    attempts: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true, default: () => new Date(Date.now() + 15 * 60 * 1000) }, // 15 minutes
  },
  { timestamps: true }
);

// Auto-delete expired codes
EmailVerificationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
EmailVerificationSchema.index({ email: 1, purpose: 1, type: 1 });

export const EmailVerification =
  mongoose.models.EmailVerification || mongoose.model("EmailVerification", EmailVerificationSchema);
