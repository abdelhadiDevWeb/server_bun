# Database migrations — CarSure DZ

Migrations are **mongosh scripts run by a person**, never automatically at startup.
None of them has been run by the remediation work.

## Procedure (every migration)

1. **Backup** (mandatory):
   `mongodump --uri="$MONGODB_URI" --gzip --archive=backup-$(date +%F-%H%M).gz`
   Check the archive is not empty: `mongorestore --gzip --archive=... --dryRun`.
2. **Dry run**: `mongosh "$MONGODB_URI" --eval 'var DRY_RUN=true' migrations/NNN_name.js`
   Read the counts it prints. Stop if anything is unexpected.
3. **Apply** in a low-traffic window: `mongosh "$MONGODB_URI" migrations/NNN_name.js`
4. **Verify**: run the "verify" queries at the bottom of the script.
5. **Rollback**: each script documents its own rollback; worst case
   `mongorestore --gzip --archive=backup-....gz --drop` (restores the whole DB to the backup).

Try every migration on a copy of production first (restore the dump into a local MongoDB).

## Index

| # | Script | What | Destructive? | Status |
|---|---|---|---|---|
| 001 | `001_performance_indexes.js` | Query indexes (pre-existing script) | No | owner-managed |
| 002 | `002_vin_partial_index.js` | Unset `vin: null/""`, replace `vin_1` by partial unique index. Fixes "only one car without VIN can exist" (E11000). | Index drop/create; unsets empty VIN values only | **Not run — needs owner** |

New collections/indexes created automatically by Mongoose on startup (non-destructive):
`sessions` (`sid` unique, TTL on `refreshExpiresAt`), `emailverifications` index `{email, purpose, type}`.
New fields with safe defaults (no migration needed): `users.tokenVersion` / `workshops.tokenVersion` (0),
`users.banned` / `workshops.banned` (false), `emailverifications.codeHash` / `attempts`.
Legacy plaintext `emailverifications.code` values expire on their own (TTL); new codes are stored hashed only.

---

## Plan A — misspelled field names (REQUIRES OWNER APPROVAL)

Fields: `verfie` (email verified), `certifie` (certified badge), `id_reciver` (messages/notifications),
`type_enegine` (cars). They are part of the **public API contract**: ~310 references in 43 files across the
server, website and app, and in every installed app build. A blind rename breaks all old clients, so it was
**not** done.

Safe expand/contract path, one field at a time:

1. **Expand (server only)**: add the correct name as a Mongoose `alias`
   (`verfie: { type: Boolean, default: false, alias: "emailVerified" }`). DB unchanged; server code
   can use the correct name; API responses unchanged.
2. **API dual-write**: responses include both names; requests accept both (Joi `.rename()`).
3. **Clients** (website, then app release) switch to the new name.
4. Wait until old app versions are below an agreed share (force-update screen if needed).
5. **Contract**: data migration `$rename` (with backup), drop the old name from responses.

`REFRECHTOKEN` / `SECRETSESSION` env vars: unused; now optional (no rename needed, can be deleted from `.env`).

## Plan B — separate account activation from subscription (REQUIRES OWNER APPROVAL)

Today `status` means two things:
- the admin toggle `PATCH /admin/users/:id/status` uses it as "account active";
- `POST /abonnement/client/sync-expired` and subscription creation overwrite it from the subscription end date.

Consequence: an admin who deactivates a user with a valid subscription is silently overridden at the next sync.

Done now (non-breaking): **`banned`** is a separate suspension flag (admin endpoint
`PUT /api/admin/accounts/:type/:id/ban`). It blocks login and revokes all sessions immediately, and the
subscription sync never touches it. Use it for moderation.

Proposed (needs a business decision):
- `status` keeps meaning **subscription active** (what the sync computes, what listings filter on).
- The admin "status" toggle in the dashboards becomes "suspend" → calls the ban endpoint.
- Optional later: derive subscription state from `ClientAbonnement.date_end` at read time and drop `status`.
