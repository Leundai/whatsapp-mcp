// Unpaired local-only Worker. Replay pre-existing synthetic receipts across
// OAuth roles, MCP and REST without opening a socket or delivering a message.
import assert from "node:assert/strict"
import { root } from "./local-test-env.mjs"
import { createHash, randomUUID } from "node:crypto"
import { localQuery } from "./paging.mjs"

const hash = (value) => createHash("sha256").update(value).digest("hex")

export async function receiptCheck(name, cookie, { call, rejected }, review) {
  const query = localQuery(name)
  assert.equal((await call("get_status")).linked, false)
  const local = root + "/accounts/" + name
  const post = (path, body, headers = {}) =>
    fetch(local + path, {
      method: "POST",
      redirect: "error",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", cookie, ...headers },
    })
  const to = "900@lid"
  const text = "local already sent"
  const attempt = randomUUID()
  const uncertain = randomUUID()
  const sentKey = "local-original"
  const lostKey = "local-uncertain"
  const simulate = (body, ref, key, id, pending) => [
    `INSERT INTO send_attempts (ref,request_hash,message_id,pending_chat,recorded_at)
      VALUES ('${ref}','${hash(JSON.stringify(["", to, body, ""]))}','${id}',${pending ? "'900@lid'" : "NULL"},${Date.now()} )`,
    `INSERT INTO send_keys(key_hash,ref) VALUES ('${hash(key)}','${ref}')`,
  ]
  await query(
    ...simulate(text, attempt, sentKey, "already-sent", false),
    ...simulate("lost reply", uncertain, lostKey, "maybe-sent", true),
  )
  const original = { to, text, idempotency_key: sentKey }
  const seen = await call("send_message", original)
  assert.equal(seen.id, "already-sent")
  assert.equal(seen.send_reference, attempt)
  assert.equal(seen.duplicate_reason, "same_key")
  assert.equal((await call("send_message", { to, text })).duplicate_reason, "same_content")
  assert.match(
    await rejected("send_message", { ...original, text: "changed" }),
    /different recipient or message/,
  )
  const replay = await post("/messages", { to, text }, { "Idempotency-Key": "local-header" })
  assert.equal(replay.status, 200)
  assert.equal((await replay.json()).send_reference, attempt)
  const legacy = await post("/send", { to, text, idempotencyKey: "local-header" })
  assert.equal(legacy.status, 200)
  assert.equal((await legacy.json()).duplicate_reason, "same_key")
  const receipt = await review("get_send_status", { idempotency_key: "local-header" })
  assert.equal(receipt.status, "sent")
  assert.equal(receipt.id, "already-sent")
  assert.equal(receipt.retries_stopped, 4)
  assert.equal(
    (await post("/messages", original, { "Idempotency-Key": "conflicting" })).status,
    400,
  )
  assert.equal(
    (await post("/messages/status", { idempotency_key: sentKey, send_reference: attempt })).status,
    400,
  )
  const lost = { to, text: "lost reply", idempotency_key: lostKey }
  const error = await rejected("send_message", lost)
  assert(error.includes(uncertain) && error.includes("get_send_status"))
  const blocked = await post("/messages", { ...lost, idempotency_key: "another-key" })
  assert.equal(blocked.status, 409)
  const failure = await blocked.json()
  assert.equal(failure.code, "send_unknown")
  assert.equal(failure.send_reference, uncertain)
  const status = await (await post("/messages/status", { idempotency_key: "another-key" })).json()
  assert.equal(status.status, "unknown")
  assert(!("id" in status))
  assert.equal((await review("get_send_status", { send_reference: uncertain })).status, "unknown")
  const diag = await call("get_diagnostics")
  assert.equal(diag.sends.unknown_24h, 1)
  const checks = async () => (await fetch(local + "/send-checks", { headers: { cookie } })).json()
  assert.equal((await fetch(local + "/send-checks")).status, 401)
  const pending = await checks()
  assert.equal(pending.checks.length, 1)
  assert.equal(pending.checks[0].send_reference, uncertain)
  assert(!JSON.stringify(pending).includes(lostKey))
  assert.equal(diag.sends.retries_stopped_24h, 6)
  for (const secret of [lostKey, sentKey, uncertain, to, text, "already-sent"])
    assert(!JSON.stringify(diag).includes(secret))
  await query(
    "INSERT INTO messages(chat_jid,id,from_me,sent_at,kind,text) VALUES ('900@lid','maybe-sent',1,123,'text','lost reply')",
  )
  const observed = await call("get_send_status", { idempotency_key: lostKey })
  assert.equal(observed.status, "observed")
  assert.equal(observed.id, "maybe-sent")
  assert.equal((await call("get_diagnostics")).sends.unknown_24h, 0)
  assert.deepEqual((await checks()).checks, [])
  const [summary] = await query(
    "SELECT SUM(unread_count),(SELECT COUNT(*) FROM send_attempts),(SELECT COUNT(*) FROM assistant_reviews) FROM chats",
  )
  assert.deepEqual(summary.rows[0], [265, 2, 265])
  assert.equal((await call("get_status")).linked, false)
  console.log(
    "Local Worker receipts OK. MCP, owner API, key conflicts, timeout, recovery and review-only status. No phone or read receipts.",
  )
}
