import mongoose, { Schema, type InferSchemaType } from "mongoose";

const WorkshopSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true, unique: true, index: true, lowercase: true },
    adr: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true, unique: true, index: true },
    password: { type: String, required: true },
    type: {
      type: String,
      enum: ['paint_vehicle', 'mechanic', 'mechanic_paint_inspector'],
      required: true,
    },
    status: { type: Boolean, default: false },
    /** Email verified (set by /auth/verify-email). Was `default: true`, which skipped email verification. */
    verfie: { type: Boolean, default: false },
    /** Certified badge — granted by an admin (PATCH /admin/workshops/:id/certifie). */
    certifie: { type: Boolean, default: false },
    price_visit_mec: { type: Number, default: null },
    price_visit_paint: { type: Number, default: null },
    /** Google Maps pin / geocoded workshop location */
    locationLat: { type: Number, default: null },
    locationLng: { type: Number, default: null },
    locationFormattedAddress: { type: String, default: null, trim: true },
    googlePlaceId: { type: String, default: null, trim: true },
    /** Parsed from geocoder (Nominatim / Google) — stored for search & admin */
    locationCity: { type: String, default: null, trim: true },
    locationRegion: { type: String, default: null, trim: true },
    locationPostalCode: { type: String, default: null, trim: true },
    locationCountry: { type: String, default: null, trim: true },
    locationNeighborhood: { type: String, default: null, trim: true },
    locationStreetLine: { type: String, default: null, trim: true },
    real_time: { type: Boolean, default: false },
    // Push notification tokens
    pushToken: { type: String, default: null, sparse: true },
    platform: { type: String, enum: ['ios', 'android'], default: null },
    deviceId: { type: String, default: null },
    pushTokenUpdatedAt: { type: Date, default: null },
    /** Incremented on password change/reset or "log out everywhere" — invalidates every issued token. */
    tokenVersion: { type: Number, default: 0 },
    /** Account blocked by an administrator (enforced on login and on every authenticated request). */
    banned: { type: Boolean, default: false },
  },
  { timestamps: true }
);

WorkshopSchema.virtual("id").get(function (this: any) {
  return this._id?.toString();
});

WorkshopSchema.set("toJSON", {
  virtuals: true,
  versionKey: false,
  transform: (_doc, ret: any) => {
    delete ret._id;
    delete ret.password;
    delete ret.pushToken;
    delete ret.deviceId;
    delete ret.tokenVersion;
    return ret;
  },
});

export type WorkshopDocument = InferSchemaType<typeof WorkshopSchema>;

export const Workshop =
  mongoose.models.Workshop || mongoose.model("Workshop", WorkshopSchema);

