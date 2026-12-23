import mongoose, { Schema } from "mongoose";

/**
 * One login session (H2). The access token carries `sid` = this document's `sid`.
 * Refresh tokens are never stored in clear: only their SHA-256 hash.
 */
const SessionSchema = new Schema(
  {
    sid: { type: String, required: true, unique: true },
    accountId: { type: Schema.Types.ObjectId, required: true, index: true },
    accountType: { type: String, required: true, enum: ["user", "workshop"] },
    refreshHash: { type: String, required: true, index: true },
    /** Hash of the previous refresh token — presenting it again means it was stolen. */
    prevRefreshHash: { type: String, default: null, index: true },
    refreshExpiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, default: null },
    lastUsedAt: { type: Date, default: () => new Date() },
    userAgent: { type: String, default: null, maxlength: 300 },
    ip: { type: String, default: null, maxlength: 64 },
  },
  { timestamps: true }
);

// Expired sessions are removed automatically by MongoDB.
SessionSchema.index({ refreshExpiresAt: 1 }, { expireAfterSeconds: 0 });

export const Session = mongoose.models.Session || mongoose.model("Session", SessionSchema);
