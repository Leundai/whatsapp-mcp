import assert from "node:assert/strict"
import { describe, expect, test } from "bun:test"
import { Archive, MIGRATIONS } from "../src/store/archive"
import { migrate } from "../src/store/migrations"
import { SendGuard } from "../src/store/sends"
import { sendKey, sendLookup } from "../src/send-schema"
import { memoryDatabase } from "./memory-database"

const chat = "301@lid"
const text = (key?: string, body = "private example", target = chat) => ({
  chat: target,
  prefix: "" as const,
  parts: [target, body, ""],
  key,
})
const unexpected = async () => {
  throw new Error("unexpected handoff")
}
const day = 86_400_000

function fixture() {
  const db = memoryDatabase()
  const archive = new Archive(db)
  const restart = () => new SendGuard(db, () => "501@lid")
  const guard = restart()
  const calls: string[] = []
  const bridge = async (reserve: () => string) => {
    const id = reserve()
    expect(id).toMatch(/^3EB0[0-9A-F]{18}$/)
    const recorded = db.sql
      .exec("SELECT pending_chat FROM send_attempts WHERE message_id=?", id)
      .one()
    expect(recorded.pending_chat).toBeTruthy()
    calls.push(id)
    return id
  }
  const age = (ms: number) => db.sql.exec("UPDATE send_attempts SET recorded_at=recorded_at-?", ms)
  return { db, archive, guard, restart, bridge, calls, age }
}

describe("Outbound idempotency", () => {
  test("one handoff for 100 concurrent requests, mixed explicit and missing keys, behind both awaits", async () => {
    const { guard, restart, calls, bridge } = fixture()
    const entered = Promise.withResolvers<void>()
    const allowStart = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const first = guard.run(text("original"), async (reserve) => {
      entered.resolve()
      await allowStart.promise
      const id = await bridge(reserve)
      started.resolve()
      await finish.promise
      return id
    })
    await entered.promise
    const preparing = await guard.status({ idempotency_key: "original" })
    expect(preparing.status).toBe("preparing")
    const compete = (n: number) => guard.run(text(n % 3 === 0 ? undefined : "retry-" + n), bridge)
    const before = Array.from({ length: 49 }, (_, i) => compete(i))
    await Bun.sleep(5)
    expect(calls).toHaveLength(0)
    await assert.rejects(guard.run(text("retry-1", "changed"), bridge), {
      code: "idempotency_conflict",
    })
    allowStart.resolve()
    await started.promise
    const during = await guard.status({ idempotency_key: "retry-1" })
    expect(during).toMatchObject({ status: "sending", send_reference: preparing.send_reference })
    expect(during).not.toHaveProperty("id")
    const after = Array.from({ length: 50 }, (_, i) => compete(i + 49))
    await Bun.sleep(5)
    expect(calls).toHaveLength(1)
    finish.resolve()
    const all = await Promise.all([first, ...before, ...after])
    expect(new Set(all.map((r) => r.id)).size).toBe(1)
    expect(new Set(all.map((r) => r.send_reference)).size).toBe(1)
    expect(all.filter((r) => !r.deduplicated)).toHaveLength(1)
    expect(all.filter((r) => r.duplicate_reason === "in_flight")).toHaveLength(99)
    expect(guard.summary()).toEqual({
      attempts_24h: 1,
      retries_stopped_24h: 99,
      unknown_24h: 0,
      in_progress: 0,
    })
    expect(await restart().status({ idempotency_key: "retry-98" })).toMatchObject({
      status: "sent",
      id: calls[0],
    })
  })

  test("keyed, unkeyed, and renamed retries survive restarts without extending the content window", async () => {
    for (const key of [undefined, "original"]) {
      const { guard, restart, calls, age, bridge } = fixture()
      const first = await guard.run(text(key), bridge)
      const second = await restart().run(text("second"), bridge)
      expect(second).toMatchObject({
        id: first.id,
        duplicate_reason: "same_content",
        deduplicated: true,
      })
      expect((await restart().run(text(), bridge)).id).toBe(first.id)
      age(121000)
      expect(await restart().run(text("second"), bridge)).toMatchObject({
        id: first.id,
        duplicate_reason: "same_key",
      })
      expect(await restart().run(text("intentional"), bridge)).toMatchObject({
        deduplicated: false,
      })
      expect((await restart().run(text("second"), bridge)).id).toBe(first.id)
      expect(calls).toHaveLength(2)
      age(day)
      expect((await restart().status({ idempotency_key: "second" })).status).toBe("not_found")
      expect((await restart().run(text("second"), bridge)).deduplicated).toBe(false)
      expect(calls).toHaveLength(3)
    }
  })

  test("same reviewed draft survives key churn beyond two minutes, a new context can send", async () => {
    const { guard, restart, bridge, age, calls } = fixture()
    const original = await guard.run({ ...text("draft"), expected: "current" }, bridge)
    age(180000)
    expect(await restart().run({ ...text(), expected: "current" }, bridge)).toMatchObject({
      id: original.id,
      duplicate_reason: "same_draft",
    })
    expect(await restart().run({ ...text("new"), expected: "new-context" }, bridge)).toMatchObject({
      deduplicated: false,
    })
    expect((await restart().run({ ...text("older-retry"), expected: "current" }, bridge)).id).toBe(
      original.id,
    )
    expect(calls).toHaveLength(2)
  })

  test("a delayed phone acknowledgement can still settle the reservation after a timeout", async () => {
    const { db, restart, bridge, calls } = fixture()
    const delayed = Promise.withResolvers<void>()
    const guard = new SendGuard(db, () => undefined, 15)
    const answer = guard.run(text("slow"), async (reserve) => {
      const id = await bridge(reserve)
      await delayed.promise
      return id
    })
    await assert.rejects(answer, { code: "send_unknown" })
    expect((await guard.status({ idempotency_key: "slow" })).status).toBe("unknown")
    await assert.rejects(restart().run(text("late"), bridge), { code: "send_unknown" })
    delayed.resolve()
    await Bun.sleep(1)
    expect(await restart().status({ idempotency_key: "late" })).toMatchObject({
      status: "sent",
      id: calls[0],
    })
    expect(calls).toHaveLength(1)
  })

  test("a preflight that resolves after its deadline cannot send", async () => {
    const { db, bridge, calls } = fixture()
    const delayed = Promise.withResolvers<void>()
    const guard = new SendGuard(db, () => undefined, 15)
    const answer = guard.run(text("waiting"), async (reserve) => {
      await delayed.promise
      return bridge(reserve)
    })
    await assert.rejects(answer, { code: "not_connected" })
    delayed.resolve()
    await Bun.sleep(1)
    expect(calls).toHaveLength(0)
    expect(guard.summary().attempts_24h).toBe(0)
  })

  test("the same key cannot cross chat, payload, quote or operation boundaries", async () => {
    const { guard, calls, bridge } = fixture()
    await guard.run(text("unique"), bridge)
    for (const changed of [
      text("unique", "different"),
      text("unique", "private example", "302@lid"),
      { ...text("unique"), parts: [chat, "private example", "reply"] },
      { ...text("unique"), prefix: "media:" as const },
      { ...text("unique"), prefix: "forward-media:" as const },
    ]) {
      await assert.rejects(guard.run(changed, bridge), {
        code: "idempotency_conflict",
        status: 409,
      })
      expect((await guard.run({ ...changed, key: undefined }, bridge)).deduplicated).toBe(false)
    }
    expect(calls).toHaveLength(6)
  })

  test("a lost response blocks all keys for a full day and matching outbound sync can resolve it", async () => {
    const { guard, restart, calls, db, bridge, age } = fixture()
    await assert.rejects(
      guard.run(text("lost"), async (reserve) => {
        await bridge(reserve)
        throw new Error("network runtime details")
      }),
      { code: "send_unknown", status: 409 },
    )
    const fresh = restart()
    const lost = await fresh.status({ idempotency_key: "lost" })
    expect(lost.status).toBe("unknown")
    expect(lost).not.toHaveProperty("id")
    expect(JSON.stringify(lost)).not.toContain("runtime details")
    age(day - 60000)
    for (const k of [undefined, "lost", "new-key"]) {
      await assert.rejects(fresh.run(text(k), bridge), {
        code: "send_unknown",
        sendReference: lost.send_reference,
      })
    }
    await assert.rejects(fresh.run(text("new-key", "different"), bridge), {
      code: "idempotency_conflict",
    })
    const echo = (target: string, fromMe: number, id: string) =>
      db.sql.exec(
        "INSERT INTO messages(chat_jid,id,from_me,sent_at,kind,text) VALUES (?,?,?,123,'text','private example')",
        target,
        id,
        fromMe,
      )
    echo("302@lid", 1, calls[0]!)
    echo(chat, 0, calls[0]!)
    echo(chat, 1, "unrelated")
    expect((await fresh.status({ idempotency_key: "new-key" })).status).toBe("unknown")
    expect(fresh.summary().unknown_24h).toBe(1)
    db.sql.exec("UPDATE messages SET from_me=1 WHERE id=? AND chat_jid=?", calls[0]!, chat)
    expect(await fresh.status({ send_reference: lost.send_reference! })).toMatchObject({
      status: "observed",
      id: calls[0],
    })
    expect(await fresh.run(text("another"), bridge)).toMatchObject({
      deduplicated: true,
      status: "observed",
      id: calls[0],
    })
    expect(fresh.summary().unknown_24h).toBe(0)
    expect(calls).toHaveLength(1)
    age(61000)
    expect((await fresh.status({ send_reference: lost.send_reference! })).status).toBe("not_found")
  })

  test("eviction while awaiting the bridge and a missing ID are both uncertain", async () => {
    const { guard, restart, calls, bridge } = fixture()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const inFlight = guard.run(text("crash"), async (reserve) => {
      await bridge(reserve)
      started.resolve()
      await release.promise
      return null
    })
    await started.promise
    expect((await guard.status({ idempotency_key: "crash" })).status).toBe("sending")
    const fresh = restart()
    expect((await fresh.status({ idempotency_key: "crash" })).status).toBe("unknown")
    await assert.rejects(fresh.run(text("retry1"), bridge), { code: "send_unknown" })
    release.resolve()
    await assert.rejects(inFlight, { code: "send_unknown" })
    await assert.rejects(fresh.run(text(), bridge), { code: "send_unknown" })
    expect(calls).toHaveLength(1)
  })

  test("no handoff or stuck key on preflight failure or a storage write failure", async () => {
    const { guard, db, calls, bridge } = fixture()
    await assert.rejects(
      guard.run(text("key"), async () => {
        throw new Error("draft changed")
      }),
      /draft changed/,
    )
    db.sql.exec(
      "CREATE TRIGGER block_key BEFORE INSERT ON send_keys BEGIN SELECT RAISE(ABORT,'failed key write'); END",
    )
    await assert.rejects(guard.run(text("key"), bridge), /failed key write/)
    expect(calls).toHaveLength(0)
    expect(guard.summary().attempts_24h).toBe(0)
    db.sql.exec("DROP TRIGGER block_key")
    expect((await guard.run(text("key"), bridge)).deduplicated).toBe(false)
  })

  test("a receipt storage error after handoff fails closed", async () => {
    const { guard, restart, db, calls, bridge } = fixture()
    db.sql.exec(
      "CREATE TRIGGER fail_receipt BEFORE UPDATE OF pending_chat ON send_attempts BEGIN SELECT RAISE(ABORT,'out of space'); END",
    )
    await assert.rejects(guard.run(text("key"), bridge), { code: "send_unknown" })
    db.sql.exec("DROP TRIGGER fail_receipt")
    await assert.rejects(restart().run(text("key"), bridge), { code: "send_unknown" })
    expect(calls).toHaveLength(1)
  })

  test("private per account, no raw body, key, or successful destination in receipts, prune and erase reset all bindings", async () => {
    const { guard, db, archive, age, bridge } = fixture()
    const key = "sensitive-key-example"
    await guard.run(text(key), bridge)
    const other = fixture()
    expect((await other.guard.status({ idempotency_key: key })).status).toBe("not_found")
    expect((await other.guard.run(text(key), other.bridge)).deduplicated).toBe(false)
    const rows = () => [
      ...db.sql.exec("SELECT * FROM send_attempts"),
      ...db.sql.exec("SELECT * FROM send_keys"),
    ]
    expect(rows()).toHaveLength(2)
    for (const value of [key, chat, "private example"])
      expect(JSON.stringify(rows())).not.toContain(value)
    age(day + 1000)
    guard.prune(Date.now())
    expect(rows()).toHaveLength(0)
    await guard.run(text(key), bridge)
    archive.clear()
    expect(rows()).toHaveLength(0)
  })

  test("2.4 receipts remain valid on upgrade with and without a key", async () => {
    const db = memoryDatabase()
    expect(MIGRATIONS.findIndex((s) => s.includes("CREATE TABLE send_attempts"))).toBe(44)
    migrate(db, "archive", MIGRATIONS.slice(0, 44))
    const request = text("from-24")
    const hash = new Bun.CryptoHasher("sha256")
      .update(JSON.stringify(["", ...request.parts]))
      .digest("hex")
    db.sql.exec(
      "INSERT INTO sent VALUES(?,?,?,?)",
      request.key!,
      "legacy-id",
      Math.floor(Date.now() / 1000),
      hash,
    )
    const archive = new Archive(db)
    expect(archive.findSend(request.key!, 86400)?.message_id).toBe("legacy-id")
    const guard = new SendGuard(db, () => undefined)
    expect(await guard.run(text("changed-key"), unexpected)).toMatchObject({
      id: "legacy-id",
      deduplicated: true,
    })
    expect((await guard.run(text(), unexpected)).id).toBe("legacy-id")
    expect((await guard.run(request, unexpected)).id).toBe("legacy-id")
    await assert.rejects(guard.run(text(request.key, "changed"), unexpected), {
      code: "idempotency_conflict",
    })
  })

  test("an explicit 2.4 receipt outranks a more recent intentional repeat", async () => {
    const { db, guard, bridge, calls } = fixture()
    const old = text("old-key")
    const oldHash = new Bun.CryptoHasher("sha256")
      .update(JSON.stringify(["", ...old.parts]))
      .digest("hex")
    db.sql.exec(
      "INSERT INTO sent VALUES(?,?,?,?)",
      old.key!,
      "first",
      Math.floor(Date.now() / 1000) - 300,
      oldHash,
    )
    const repeat = await guard.run(text("second"), bridge)
    expect(repeat.id).toBe(calls[0]!)
    expect((await guard.run(old, bridge)).id).toBe("first")
    expect((await guard.run(text("second"), bridge)).id).toBe(repeat.id)
    expect(calls).toHaveLength(1)
  })

  test("learning a phone's WhatsApp ID during recovery does not turn a retry into another send", async () => {
    const { db, archive, guard, bridge, calls, restart } = fixture()
    const phone = "1234567890@s.whatsapp.net"
    const original = text("phone", "example", phone)
    await assert.rejects(
      guard.run(original, async (reserve) => {
        await bridge(reserve)
        return undefined
      }),
      { code: "send_unknown" },
    )
    archive.learnPair(phone, chat)
    const same = { ...text("alias", "example"), alternateParts: original.parts }
    await assert.rejects(restart().run(same, bridge), { code: "send_unknown" })
    db.sql.exec(
      "INSERT INTO messages(chat_jid,id,from_me,sent_at,kind,text) VALUES(?,?,1,123,'text','example')",
      chat,
      calls[0]!,
    )
    expect(await restart().run(same, bridge)).toMatchObject({ id: calls[0], status: "observed" })
    expect(calls).toHaveLength(1)
  })

  test("input validation excludes ambiguous lookups and empty or malformed keys", () => {
    for (const key of ["", "  ", " abc", "abc ", "\u0000", "test\u0000", "a".repeat(201)]) {
      expect(sendKey.safeParse(key).success).toBe(false)
    }
    expect(sendLookup.safeParse({}).success).toBe(false)
    expect(
      sendLookup.safeParse({ idempotency_key: "key", send_reference: crypto.randomUUID() }).success,
    ).toBe(false)
  })
})
