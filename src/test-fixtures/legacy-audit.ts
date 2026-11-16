/**
 * Copied from src/db.ts at commit 0651aeef9a74dad3db8a0bc184514a9b9106a3a5.
 * The only deviation is omitting IF NOT EXISTS from CREATE TABLE IF NOT EXISTS audit.
 */
export const LEGACY_AUDIT_SQL = `CREATE TABLE audit (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  bundleId TEXT,
  entryId TEXT,
  actorUser TEXT NOT NULL,
  actorAccount TEXT NOT NULL,
  reason TEXT
)`
