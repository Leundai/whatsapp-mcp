import { describe, expect, test } from "bun:test"
import { Archive, MIGRATIONS } from "../src/store/archive"
import { migrate } from "../src/store/migrations"
import {
  DAY_MS,
  dayStart,
  addCounts,
  lastSync,
  pruneOperations,
  readOperations,
} from "../src/store/operations"
import { AiBudget, usageReport } from "../src/usage"
import { memoryDatabase } from "./memory-database"

const now = Date.parse("2026-12-20T00:02:00Z")
const whisper = "@cf/openai/whisper-large-v3-turbo"
const mistral = "@cf/mistralai/mistral-small-3.1-24b-instruct"
function fixture() {
  const db = memoryDatabase()
  const archive = new Archive(db)
  return {
    db,
    archive,
    budget: new AiBudget(db),
    usage: () => readOperations(db, Date.now()).today,
  }
}
describe("Aggregate activity and sync", () => {
  test("2.5 upgrade keeps private data and pending sends in place and starts with no invented history", () => {
    const db = memoryDatabase()
    const prior = MIGRATIONS.findIndex((step) => step.includes("CREATE TABLE operations_daily"))
    expect(prior).toBe(50)
    migrate(db, "archive", MIGRATIONS.slice(0, prior))
    db.sql.exec("INSERT INTO chats(jid,unread_count) VALUES('fixture@lid',17)")
    db.sql.exec(
      "INSERT INTO send_attempts(ref,request_hash,message_id,pending_chat,recorded_at) VALUES ('ref','hash','msg','fixture@lid',?)",
      now,
    )
    db.sql.exec("INSERT INTO send_keys(key_hash,ref) VALUES('key','ref')")
    const archive = new Archive(db)
    expect(readOperations(db, now).first_recorded_at).toBeNull()
    expect(lastSync(db, now)).toBeNull()
    addCounts(db, { tool_calls: 1 }, now, true)
    const after = new Archive(db)
    expect(after.getChat("fixture@lid")?.unreadCount).toBe(17)
    expect(
      db.sql
        .exec("SELECT message_id, pending_chat FROM send_attempts JOIN send_keys USING(ref)")
        .one(),
    ).toEqual({ message_id: "msg", pending_chat: "fixture@lid" })
    expect(lastSync(db, now)).toBe(now)
    expect(JSON.stringify(readOperations(db, now, true))).not.toContain("fixture")
    expect(
      Object.values(db.sql.exec("SELECT * FROM operations_daily").one()).every(
        (n) => typeof n === "number",
      ),
    ).toBe(true)
    archive.clear()
    expect(readOperations(db, now, true).daily).toEqual([])
    expect(lastSync(db, now)).toBeNull()
  })
  test("exactly 30 UTC dates, independent of 24-hour receipts, out-of-order events and local DST", () => {
    const { db } = fixture()
    for (let i = 0; i < 34; i++)
      addCounts(db, { tool_calls: i + 1, duplicates_stopped: 1 }, now - i * DAY_MS)
    addCounts(db, { send_attempts: 3 }, now - 180_000, true)
    addCounts(db, { reconnects: 2, retries: 4 }, now - 5, true)
    addCounts(db, { slow_calls: 1, failed_calls: 1 }, now - 10, true)
    expect(lastSync(db, now)).toBe(now - 5)
    const summary = readOperations(db, now)
    expect(summary.daily).toBeUndefined()
    expect(summary.totals).toMatchObject({
      tool_calls: 465,
      duplicates_stopped: 30,
      send_attempts: 3,
      retries: 4,
      reconnects: 2,
      failed_calls: 1,
      slow_calls: 1,
    })
    expect(summary.today).toMatchObject({ tool_calls: 1, send_attempts: 0 })
    expect(summary.from).toBe("2026-11-21")
    const history = readOperations(db, now, true)
    expect(history.daily).toHaveLength(30)
    expect(history.daily?.[0]?.date).toBe("2026-12-20")
    expect(history.daily?.at(-1)?.date).toBe(history.from)
    pruneOperations(db, now)
    expect(db.sql.exec("SELECT COUNT(*) AS n FROM operations_daily").one()).toEqual({ n: 30 })
    expect(readOperations(db, now + 30 * DAY_MS, true).daily).toEqual([])
    expect(lastSync(db, now + 30 * DAY_MS)).toBeNull()
  })
  test("one connector forecast is an estimate and standby has no always-on projection", () => {
    const { db } = fixture()
    const today = readOperations(db, now).today
    const active = usageReport(today, now, 12345, true)
    expect(active.scope).toBe("this_connector")
    expect(active.database_bytes).toBe(12345)
    expect(active.ai.resets_at).toBe("2026-12-21T00:00:00.000Z")
    expect(active.runtime).toMatchObject({
      projected_gb_seconds: 342835,
      included_gb_seconds: 400000,
    })
    expect(usageReport(today, now, undefined, false).runtime.projected_gb_seconds).toBeNull()
  })
})
describe("Local AI budget", () => {
  test("parallel calls and restarts share the reservation and cannot spend it again", () => {
    const { db, budget, usage } = fixture()
    addCounts(db, { estimated_neurons: 8953 })
    const measure = budget.voice(whisper, 60)
    expect(usage().estimated_neurons).toBe(9000)
    expect(() => new AiBudget(db).voice(whisper, 1)).toThrow("budget")
    expect(() => budget.image(mistral)).toThrow("budget")
    expect(usage()).toMatchObject({ image_jobs: 0, voice_jobs: 1, ai_limited: 2 })
    measure(3.4)
    measure(1)
    expect(usage()).toMatchObject({ voice_seconds: 4, estimated_neurons: 8957 })
    new AiBudget(db).voice(whisper, 1)
    expect(usage().estimated_neurons).toBe(8958)
  })
  test("unknown audio and images hold conservative reserves until provider usage arrives", () => {
    const { budget, usage } = fixture()
    const measured = budget.voice(whisper)
    expect(usage()).toMatchObject({
      voice_seconds: 0,
      estimated_neurons: 234,
      unknown_durations: 1,
    })
    measured(Number.NaN)
    expect(usage().unknown_durations).toBe(1)
    measured(60)
    expect(usage()).toMatchObject({
      voice_seconds: 60,
      estimated_neurons: 47,
      unknown_durations: 0,
    })
    const report = budget.image(mistral)
    expect(usage()).toMatchObject({ image_jobs: 1, estimated_neurons: 303 })
    report({ prompt_tokens: 1000, completion_tokens: 100 })
    expect(usage().estimated_neurons).toBe(84)
    budget.voice("@cf/deepgram/nova-3", 60)
    expect(usage().estimated_neurons).toBe(557)
    expect(() => budget.voice(whisper, 99999)).toThrow("local AI budget")
  })
  test("midnight resets the guard and late completions do not recreate erased rows", () => {
    const { db, archive, budget, usage } = fixture()
    addCounts(db, { estimated_neurons: 9000 }, dayStart(Date.now()) - 1)
    const voice = budget.voice(whisper, 15)
    expect(usage().voice_jobs).toBe(1)
    expect(usage().estimated_neurons).toBe(12)
    archive.clear()
    voice(25)
    expect(usage().estimated_neurons).toBe(0)
    expect(db.sql.exec("SELECT count(*) n FROM operations_daily").one()).toEqual({ n: 0 })
  })
})
