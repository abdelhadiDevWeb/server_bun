/**
 * Migration 002 — VIN uniqueness only when a VIN is present.
 *
 * Problem: `cars.vin_1` was { unique: true, sparse: true } while the schema defaulted
 * `vin` to null. A sparse index still indexes explicit nulls, so only ONE car without a
 * VIN could be stored; every other VIN-less listing failed with E11000.
 *
 * NOT RUN AUTOMATICALLY. Run during a maintenance window:
 *   1. Backup:   mongodump --uri="$MONGODB_URI" --collection=cars --out=./backup-002
 *   2. Dry run:  mongosh "$MONGODB_URI" --eval 'var DRY_RUN=true' migrations/002_vin_partial_index.js
 *   3. Apply:    mongosh "$MONGODB_URI" migrations/002_vin_partial_index.js
 *
 * Rollback: drop "vin_unique_when_present", recreate
 *   db.cars.createIndex({ vin: 1 }, { unique: true, sparse: true, name: "vin_1" })
 * (only possible again while at most one car has vin: null).
 */
/* global db, print */
const dry = typeof DRY_RUN !== "undefined" && DRY_RUN;
const cars = db.getCollection("cars");

const nullOrEmpty = { $or: [{ vin: null }, { vin: "" }] };
const toUnset = cars.countDocuments(nullOrEmpty);
print(`cars with vin null/empty (will have the field removed): ${toUnset}`);

const dupes = cars
  .aggregate([
    { $match: { vin: { $type: "string", $ne: "" } } },
    { $group: { _id: "$vin", n: { $sum: 1 }, ids: { $push: "$_id" } } },
    { $match: { n: { $gt: 1 } } },
  ])
  .toArray();
if (dupes.length) {
  print(`ABORT: ${dupes.length} VIN values are duplicated — resolve them manually first:`);
  dupes.forEach((d) => print(`  ${d._id}: ${d.ids.join(", ")}`));
  quit(1);
}

const existing = cars.getIndexes().map((i) => i.name);
print(`existing indexes: ${existing.join(", ")}`);

if (dry) {
  print("DRY RUN — no change made.");
} else {
  const r = cars.updateMany(nullOrEmpty, { $unset: { vin: "" } });
  print(`unset vin on ${r.modifiedCount} documents`);
  if (existing.includes("vin_1")) {
    cars.dropIndex("vin_1");
    print("dropped vin_1");
  }
  if (!existing.includes("vin_unique_when_present")) {
    cars.createIndex(
      { vin: 1 },
      { unique: true, name: "vin_unique_when_present", partialFilterExpression: { vin: { $type: "string" } } }
    );
    print("created vin_unique_when_present");
  }
  print("done");
}
