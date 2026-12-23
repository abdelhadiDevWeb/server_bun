import mongoose, { Schema, type InferSchemaType } from "mongoose";

const CarSchema = new Schema(
  {
    brand: { type: String, required: true, trim: true },
    model: { type: String, required: true, trim: true },
    year: { type: Number, required: true, min: 1900, max: new Date().getFullYear() + 1 },
    km: { type: Number, required: true, min: 0 },
    price: { type: Number, required: true, min: 0 },
    status: { 
      type: String, 
      enum: ['no_proccess', 'en_attente', 'actif', 'sold'], 
      default: 'no_proccess' 
    },
    images: [{ type: String, required: true }], // Array of image paths
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true }, // Reference to User (seller)
    vin: {
      type: String,
      trim: true,
      uppercase: true,
      // No default: a car without VIN simply has no `vin` field (see unique index below).
    }, // Vehicle Identification Number
    vinData: { 
      type: Schema.Types.Mixed, 
      default: null 
    }, // VIN decoded data from API
    vinRemark: {
      type: String,
      trim: true,
      default: null
    }, // VIN remark (e.g., "2020 Toyota Camry")
    status_vin: {
      type: Boolean,
      default: false
    }, // VIN validation status: true if VIN is valid, false otherwise
    color: {
      type: String,
      trim: true,
      default: null
    }, // Car color
    ports: {
      type: Number,
      min: 2,
      max: 6,
      default: null
    }, // Number of doors (ports)
    boite: {
      type: String,
      enum: ['manuelle', 'auto', 'semi-auto'],
      default: null
    }, // Transmission type (gearbox)
    type_gaz: {
      type: String,
      enum: ['diesel', 'gaz', 'essence', 'electrique'],
      default: null
    }, // Fuel type
    type_enegine: {
      type: String,
      trim: true,
      default: null
    }, // Engine type
    description: {
      type: String,
      trim: true,
      default: null
    }, // Car description
    accident: {
      type: Boolean,
      default: false
    }, // Has the car been in an accident
    usedby: {
      type: String,
      trim: true,
      default: null
    }, // Used by (e.g., "Particulier", "Professionnel")
    qr: {
      type: String,
      trim: true,
      default: null
    }, // QR code URL for verification status
    warningSentAt: {
      type: Date,
      default: null
    }, // Date when warning was sent
    warningExpiresAt: {
      type: Date,
      default: null
    }, // Date when warning expires (24h after warning sent)
    locationLat: {
      type: Number,
      default: null,
    },
    locationLng: {
      type: Number,
      default: null,
    },
    locationCommune: {
      type: String,
      trim: true,
      default: null,
    },
    locationWilaya: {
      type: String,
      trim: true,
      default: null,
    },
    locationDaira: {
      type: String,
      trim: true,
      default: null,
    },
    locationFormattedAddress: {
      type: String,
      trim: true,
      default: null,
    },
  },
  { timestamps: true }
);

CarSchema.virtual("id").get(function (this: any) {
  return this._id?.toString();
});

// Add database indexes for optimal query performance
CarSchema.index({ status: 1, createdAt: -1 }); // Public search with status filter
CarSchema.index({ owner: 1, createdAt: -1 }); // User's cars
CarSchema.index({ brand: 1, model: 1, status: 1 }); // Brand/model search
CarSchema.index({ price: 1, status: 1 }); // Price filtering
CarSchema.index({ year: 1, km: 1, status: 1 }); // Year/mileage filtering
// VIN uniqueness only when a VIN is present. The previous `sparse` index still indexed
// `vin: null`, so only ONE car without VIN could exist. Existing databases: run
// migrations/002_vin_partial_index.js to replace the old index.
CarSchema.index(
  { vin: 1 },
  { unique: true, name: "vin_unique_when_present", partialFilterExpression: { vin: { $type: "string" } } }
);

CarSchema.set("toJSON", {
  virtuals: true,
  versionKey: false,
  transform: (_doc, ret: any) => {
    delete ret._id;
    return ret;
  },
});

export type CarDocument = InferSchemaType<typeof CarSchema>;

export const Car =
  mongoose.models.Car || mongoose.model("Car", CarSchema);
