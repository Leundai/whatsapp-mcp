import type { SqlDatabase } from "./sql"

// One row per active UTC date. Only these numeric fields can be persisted.
// Never retain a recipient, tool argument, error, draft, message ID, or key here.
const originalCounters = {
  tool_calls: 0,
  failed_calls: 0,
  slow_calls: 0,
  send_attempts: 0,
  duplicates_stopped: 0,
  reconnects: 0,
  retries: 0,
  unlinks: 0,
  voice_jobs: 0,
  voice_seconds: 0,
  unknown_durations: 0,
  image_jobs: 0,
  estimated_neurons: 0,
  ai_limited: 0,
}
const empty = { ...originalCounters }
type Counts = typeof empty
type Day = Counts & { day: number; first_at: number; last_sync_at: number | null }
const fields = Object.keys(empty).filter((key): key is keyof Counts => Object.hasOwn(empty, key))
export const DAY_MS = 86_400_000
const DAYS = 30
export const dayStart = (now: number) => Math.floor(now / DAY_MS) * DAY_MS
const start = (now: number) => dayStart(now) - (DAYS - 1) * DAY_MS
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10)

// The previous Worker ignores this table. Keep its original columns fixed when
// adding later migrations so upgrades and new installations have the same schema.
const originalFields = Object.keys(originalCounters)
export const DAILY_SCHEMA = `CREATE TABLE operations_daily (
  day INTEGER PRIMARY KEY,
  first_at INTEGER NOT NULL,
  last_sync_at INTEGER,
  ${originalFields.map((field) => field + " INTEGER NOT NULL DEFAULT 0").join(", ")}
)`

// Column names come exclusively from the fixed list above. All values are bound.
const add = `INSERT INTO operations_daily (day,first_at,last_sync_at,${fields.join(",")})
  VALUES (?,?,?,${fields.map(() => "?").join(",")})
  ON CONFLICT(day) DO UPDATE SET
  first_at=min(first_at,excluded.first_at),
  last_sync_at=CASE WHEN excluded.last_sync_at IS NULL THEN last_sync_at
    ELSE max(coalesce(last_sync_at,0),excluded.last_sync_at) END,
  ${fields.map((field) => field + "=" + field + "+excluded." + field).join(",")}`

export function addCounts(
  db: SqlDatabase,
  counts: Partial<Counts>,
  now = Date.now(),
  sync = false,
) {
  db.sql.exec(add, dayStart(now), now, sync ? now : null, ...fields.map((key) => counts[key] ?? 0))
}

// Statistics must never turn a successful handoff or a connection update into
// a failed operation. AI reservations, on the other hand, must fail closed.
export function recordCounts(
  db: SqlDatabase,
  counts: Partial<Counts>,
  now = Date.now(),
  sync = false,
) {
  try {
    addCounts(db, counts, now, sync)
  } catch {
    console.warn({ event: "operations_unavailable" })
  }
}

export function lastSync(db: SqlDatabase, now: number) {
  return db.sql
    .exec<{ at: number | null }>(
      "SELECT MAX(last_sync_at) AS at FROM operations_daily WHERE day BETWEEN ? AND ?",
      start(now),
      dayStart(now),
    )
    .one().at
}

export function pruneOperations(db: SqlDatabase, now: number) {
  db.sql.exec("DELETE FROM operations_daily WHERE day < ?", start(now))
}

export function readOperations(db: SqlDatabase, now: number, includeDaily = false) {
  const today = dayStart(now)
  const rows = db.sql
    .exec<Day>(
      "SELECT * FROM operations_daily WHERE day BETWEEN ? AND ? ORDER BY day DESC LIMIT 30",
      start(now),
      today,
    )
    .toArray()
  const totals = { ...empty }
  let current = { ...empty }
  const daily = []
  for (const row of rows) {
    const counts = { ...empty }
    for (const field of fields) {
      counts[field] = row[field]
      totals[field] += row[field]
    }
    if (row.day === today) current = counts
    if (includeDaily) daily.push({ date: date(row.day), ...counts })
  }
  const earliest = rows.at(-1)
  return {
    days: DAYS,
    timezone: "UTC",
    from: date(start(now)),
    through: date(today),
    first_recorded_at: earliest ? new Date(earliest.first_at).toISOString() : null,
    totals,
    today: current,
    ...(includeDaily ? { daily } : {}),
  }
}
