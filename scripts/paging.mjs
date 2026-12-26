// Seed only a fresh, disposable, unpaired local Wrangler account. The local
// Explorer API is unavailable on deployed Workers. Never follow redirects.
import assert from "node:assert/strict"
import { root } from "./local-test-env.mjs"

const endpoint =
  root +
  "/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/whatsapp-mcp-WhatsAppAccount/query"

export function localQuery(name) {
  assert.match(name, /^local-check-[a-f0-9]{8}$/)
  return async (...sql) => {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        durable_object_name: name,
        queries: sql.map((statement) => ({ sql: statement })),
      }),
    })
    const data = await response.json()
    assert(data.success, JSON.stringify(data.errors))
    return data.result
  }
}

export async function pagingCheck(name, call, dashboard) {
  const query = localQuery(name)
  assert.equal((await call("get_status")).linked, false)
  assert.equal((await query("SELECT COUNT(*) FROM messages"))[0].rows[0][0], 0)
  const count = 247
  const chat = "900@lid"
  const at = Math.floor(Date.now() / 1000) - 600
  await query(
    `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<${count})
      INSERT INTO messages (chat_jid,id,from_me,sender_jid,sent_at,kind,text,quoted_id)
      SELECT '${chat}','id-'||i,0,'${chat}',${at}+(i/50),'text','fixture question '||i,
        CASE WHEN i=${count} THEN 'id-1' ELSE NULL END FROM seq ORDER BY i`,
    `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<18)
      INSERT INTO messages (chat_jid,id,from_me,sent_at,kind,text)
      SELECT i||'@lid','other-'||i,i%3=0,${at}-10,'text','sample '||i FROM seq`,
    "INSERT INTO chats (jid,last_message_at,unread_count) SELECT chat_jid,MAX(sent_at),COUNT(*) FROM messages GROUP BY chat_jid",
  )
  const page = await call("get_messages", { chat, limit: 3, transcribe: false })
  assert.equal(page.latest_message_id, "id-" + count)
  assert.equal(page.next_before_message_id, "id-245")
  const reviewed = await call("get_assistant_reviews", { chat })
  assert.equal(reviewed.messages.length, 3, "the extra pagination row stays private")
  assert(reviewed.messages.every((entry) => entry.chat_unread === count))
  const history = await dashboard()
  assert.equal(history.messages.length, 3)
  assert.deepEqual(history.messages, reviewed.messages)
  const context = await call("get_message_context", {
    chat,
    message_id: "id-247",
    around: 4,
    transcribe: false,
  })
  assert.equal(context.quoted_preview.message_id, "id-1")
  assert.deepEqual(
    context.messages.map((row) => row.id),
    ["id-243", "id-244", "id-245", "id-246", "id-247"],
  )
  const seen = page.messages.map((row) => row.id)
  let before = page.next_before_message_id
  while (before) {
    assert(seen.length < count)
    const result = await call("get_messages", {
      chat,
      before_message_id: before,
      limit: 61,
      transcribe: false,
    })
    seen.unshift(...result.messages.map((row) => row.id))
    before = result.next_before_message_id
  }
  assert.deepEqual(
    seen,
    Array.from({ length: count }, (_, i) => "id-" + (i + 1)),
  )
  for (const [tool, args, key, total] of [
    ["search_messages", { query: "fixture", limit: 47 }, "results", count],
    ["list_chats", { limit: 7 }, "chats", 19],
    ["get_follow_ups", { limit: 5 }, "chats", 13],
    ["get_inbox_brief", { limit: 7 }, "chats", 19],
    ["get_assistant_reviews", { chat, limit: 48 }, "messages", count],
  ]) {
    let offset = 0
    const ids = new Set()
    do {
      const result = await call(tool, { ...args, offset })
      assert(result.warning)
      for (const row of result[key]) {
        const id = row.message_id ?? row.id ?? row.jid ?? row.chat_jid
        assert(id && !ids.has(id), tool)
        ids.add(id)
      }
      offset = result.next_offset
      assert(offset === null || offset === ids.size)
    } while (offset !== null)
    assert.equal(ids.size, total, tool)
  }
  const [totals] = await query(
    "SELECT SUM(unread_count), (SELECT COUNT(*) FROM assistant_reviews), (SELECT COUNT(*) FROM sent), (SELECT COUNT(*) FROM send_attempts) FROM chats",
  )
  assert.deepEqual(totals.rows[0], [count + 18, count + 18, 0, 0])
  console.log(
    "Local Worker paging OK. 265 messages, 19 chats, 13 follow-up candidates, 265 still unread, no sends.",
  )
}
