// Run separately with Bun so the module mocks cannot affect the rest of the suite.
// This test exercises the actual account class and local SQLite. No network or phone.
import { mock } from "bun:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { makeMessageMethodsCore } from "@oxidezap/baileyrs/lib/Socket/messages-core.js"
import { proto } from "@oxidezap/baileyrs/lib/WAProto/runtime.js"
import { memoryDatabase } from "../test/memory-database.ts"

let now = Date.UTC(2026, 11, 20, 12)
Date.now = () => now
globalThis.scheduler = { wait: () => new Promise(() => {}) }
globalThis.fetch = () => {
  throw new Error("Unexpected network access")
}
const jid = "1234567890@s.whatsapp.net"
let sends = 0
let uploads = 0
let dropNextReply = false
let reconnectOnAudio = false
let receipts = 0
let aiVoices = 0
let aiImages = 0
let aiDocuments = 0
let audioDownloads = 0
let ended = 0
let alarm = null
const sockets = []
const kv = new Map([
  ["wants_connection", true],
  ["wa_version", { at: now, version: [2, 3000, 1] }],
])
kv.put = (key, value) => kv.set(key, value)
const storage = {
  ...memoryDatabase(),
  kv,
  get: async (k) => kv.get(k),
  put: async (k, v) => kv.set(k, v),
  delete: async (k) => kv.delete(k),
  setAlarm: async (at) => {
    alarm = at
  },
  getAlarm: async () => alarm,
  deleteAlarm: async () => {
    alarm = null
  },
}
const tasks = []
const ctx = {
  storage,
  blockConcurrencyWhile: (fn) => tasks.push(fn()),
  waitUntil: (p) => tasks.push(p),
}
// Exercise the installed WhatsApp message generator and protobuf encoder.
// Only the final transport and upload service are fakes.
const network = {
  async uploadMedia(bytes) {
    uploads++
    return {
      url: "https://example.invalid/file",
      directPath: "/file",
      fileLength: bytes.byteLength,
      mediaKey: new Uint8Array(32),
      fileEncSha256: new Uint8Array(32),
      fileSha256: new Uint8Array(32),
    }
  },
  async relayMessageBytesWithOptions(target, bytes, messageId) {
    const reservation = storage.sql
      .exec("SELECT pending_chat FROM send_attempts WHERE message_id=?", messageId)
      .one()
    assert.equal(reservation.pending_chat, target)
    assert.match(messageId, /^3EB0[0-9A-F]{18}$/)
    assert(proto.Message.decode(bytes))
    sends++
    await Bun.sleep(5)
    if (dropNextReply) {
      dropNextReply = false
      throw new Error("fixture socket failed after handoff")
    }
    return messageId
  },
}
const { sendMessage } = makeMessageMethodsCore(
  {
    getUser: () => ({ id: jid }),
    fullConfig: { emitOwnEvents: false },
    // oxlint-disable-next-line typescript/no-unsafe-class-instance-assignment -- the test double prevents live transport and upload calls
    withClient: (fn) => fn(network),
  },
  (_, data) => proto.Message.encode(data).finish(),
)
async function flush() {
  while (tasks.length) await Promise.all(tasks.splice(0))
}
mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    ctx
    env
    constructor(state, env) {
      this.ctx = state
      this.env = env
    }
  },
}))
mock.module("../src/wasm.ts", () => ({}))
mock.module("@oxidezap/baileyrs/host", () => ({
  createAuthenticationState: async () => ({ creds: { registered: true, me: { id: jid } } }),
  DisconnectReason: { loggedOut: 401 },
}))
mock.module("../src/whatsapp/socket.ts", () => ({
  makeSocket(config) {
    assert.equal(config.markOnlineOnConnect, false)
    const socket = {
      ev: new EventEmitter(),
      user: { id: jid },
      end: async () => {
        ended++
      },
      readMessages: async () => {
        receipts++
      },
      sendReceipt: async () => {
        receipts++
      },
      sendReceipts: async () => {
        receipts++
      },
      downloadMedia: async (message, type) => {
        const id = message.key.id
        assert(
          [
            "p",
            "pdf",
            "mid-flight",
            "mid-text",
            "mid-original",
            "voice-a",
            "voice-b",
            "voice-c",
          ].includes(id),
        )
        if (id.startsWith("mid-"))
          storage.sql.exec(
            "UPDATE messages SET deleted=1 WHERE chat_jid=? AND id=?",
            message.key.remoteJid,
            id,
          )
        if (message.message.audioMessage) audioDownloads++
        if (type === "buffer") return Uint8Array.of(1, 2, 3)
        // Keep parallel tool requests in flight together, as on the phone.
        await Bun.sleep(12)
        return [Uint8Array.of(1, 2, 3)]
      },
      sendMessage,
    }
    sockets.push(socket)
    return socket
  },
}))
const { WhatsAppAccount } = await import("../src/account.ts")
const env = {
  TIMEZONE: "UTC",
  VISIT_MINUTES: "0",
  TRANSCRIBE_MODEL: "@cf/openai/whisper-large-v3-turbo",
  DESCRIBE_MODEL: "@cf/mistralai/mistral-small-3.1-24b-instruct",
  AI: {
    async toMarkdown({ name, blob }) {
      assert.equal(name, "note.pdf")
      assert.equal(blob.type, "application/pdf")
      assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), Uint8Array.of(1, 2, 3))
      aiDocuments++
      return { format: "markdown", data: "Sample document text" }
    },
    async run(model, input) {
      if (model === env.TRANSCRIBE_MODEL) {
        assert.equal(input.audio, "AQID")
        assert.equal(input.vad_filter, true)
        aiVoices++
        if (reconnectOnAudio) {
          reconnectOnAudio = false
          const device = sockets.at(-1)
          update(device, { connection: "connecting", receivedPendingNotifications: false })
          now += 1000
          update(device, { connection: "open", receivedPendingNotifications: true })
        }
        return { text: "sample transcript", transcription_info: { duration: 15.2 } }
      }
      assert.equal(model, env.DESCRIBE_MODEL)
      assert.equal(input.messages[1].content[1].image_url.url, "data:image/png;base64,AQID")
      aiImages++
      return { response: "sample photo", usage: { prompt_tokens: 1000, completion_tokens: 100 } }
    },
  },
}
const account = new WhatsAppAccount(ctx, env)
await flush()
assert.equal(account.status().linked, true)
assert.equal(account.status().owner, jid)
assert(alarm)
async function fire() {
  now = alarm
  alarm = null
  await account.alarm()
  await flush()
}
const update = (socket, event) => socket.ev.emit("connection.update", event)
await fire()
assert.equal(sockets.length, 1)
await fire()
await fire()
assert.equal(ended, 1)
assert.equal(account.status().health.reason, "timeout")
await fire()
assert.equal(sockets.length, 2)
update(sockets[0], { connection: "open" })
assert.equal(account.status().state, "connecting")
// The pinned bridge normally announces offline delivery *before* open.
update(sockets[1], { receivedPendingNotifications: true })
assert.equal(account.diagnostics().caught_up, false)
assert.equal(account.diagnostics().last_sync_at, null)
now += 250
update(sockets[1], { connection: "open" })
await flush()
assert.equal(account.status().state, "open")
assert.equal(account.diagnostics().caught_up, true)
const firstSync = new Date(now).toISOString()
assert.equal(account.diagnostics().last_sync_at, firstSync)
now += 5000
await account.wake()
assert.equal(account.diagnostics().last_sync_at, firstSync, "reading must never fake a fresh sync")
update(sockets[1], { connection: "connecting", receivedPendingNotifications: false })
await flush()
assert.equal(account.diagnostics().caught_up, false)
assert.equal(account.diagnostics().sync_state, "reconnecting")
assert.equal(account.status().health.lastDrop, now)
assert.equal(account.status().health.reason, "transport")
update(sockets[1], { receivedPendingNotifications: true })
assert.equal(account.diagnostics().caught_up, false, "delivery alone cannot establish freshness")
assert.equal(account.diagnostics().pending_delivered_at, null)
assert.equal(account.diagnostics().last_sync_at, firstSync)
assert(account.diagnostics().warning)
// The next internal retry invalidates the previous delivery, even on one socket.
update(sockets[1], { connection: "connecting", receivedPendingNotifications: false })
update(sockets[0], { receivedPendingNotifications: true })
now += 1000
update(sockets[1], { connection: "open" })
assert.equal(account.diagnostics().sync_state, "syncing")
assert.equal(account.diagnostics().caught_up, false)
assert.equal(account.diagnostics().last_sync_at, firstSync)
assert.equal(sockets.length, 2)
const waiting = account.wake()
now += 400
update(sockets[1], { receivedPendingNotifications: true })
await flush()
assert.equal((await waiting).caught_up, true)
assert.equal(account.diagnostics().last_sync_at, new Date(now).toISOString())
assert.equal(account.diagnostics().operations.totals.reconnects, 1)
assert.equal(account.diagnostics().operations.totals.retries, 2)
assert.equal(account.diagnostics().usage.runtime.projected_gb_seconds, 342835)
now += 1000
update(sockets[1], { receivedPendingNotifications: false })
assert.equal(account.diagnostics().sync_state, "syncing")
update(sockets[1], { receivedPendingNotifications: true })
await flush()
assert.equal(account.diagnostics().caught_up, true)
assert.equal(account.diagnostics().operations.totals.retries, 2)
const batch = { chats: [], contacts: [], messages: [], progress: 63 }
sockets[1].ev.emit("messaging-history.set", batch)
assert.equal(account.diagnostics().sync_state, "syncing")
await assert.rejects(
  account.send({ to: jid, text: "unapproved due to sync", expectedLatestId: "draft-check" }),
  /Wait for WhatsApp to finish syncing/,
)
assert.equal(sends, 0)
assert.equal(account.diagnostics().operations.totals.send_attempts, 0)
sockets[1].ev.emit("messaging-history.set", { ...batch, progress: 100 })
assert.equal(account.diagnostics().sync_state, "current")
const incoming = {
  key: { id: "fixture-live", remoteJid: "902@lid", fromMe: false },
  messageTimestamp: Math.floor(now / 1000),
  message: { conversation: "mock change" },
}
now += 1000
const lastLive = new Date(now).toISOString()
sockets[1].ev.emit("messages.upsert", { type: "notify", messages: [incoming] })
await flush()
assert.equal(account.diagnostics().last_sync_at, lastLive)
now += 1000
sockets[1].ev.emit("messages.upsert", { type: "notify", messages: [incoming] })
assert.equal(account.diagnostics().last_sync_at, lastLive, "an archive replay is not a new sync")
sockets[1].ev.emit("chats.delete", ["902@lid"])
assert.equal(sockets.length, 2)
for (let i = 0; i < 9; i++)
  account.recordTool({
    tool: "get_status",
    ok: true,
    at: now + i,
    ms: 2,
    reference: "diagnostic-" + i,
  })
assert.equal(account.diagnostics().tools.length, 6)
assert.equal(account.diagnostics().operations.totals.tool_calls, 9)
assert(!JSON.stringify(account.diagnostics()).includes(jid))
const send = () => account.send({ to: jid, text: "local fixture", idempotencyKey: "one" })
const results = await Promise.all([send(), send(), send()])
assert.equal(sends, 1)
assert.equal(results.filter((r) => r.deduplicated).length, 2)
assert.equal(account.diagnostics().operations.totals.send_attempts, 1)
assert.equal(account.diagnostics().operations.totals.duplicates_stopped, 2)
update(sockets[1], { connection: "close" })
await flush()
assert.equal(account.status().linked, true)
assert.equal(account.status().state, "closed")
assert.equal(account.diagnostics().caught_up, false)
assert.equal(account.diagnostics().pending_delivered_at, null)
assert(account.diagnostics().last_sync_at)
assert(alarm > now && alarm <= now + 3000)
await fire()
assert.equal(sockets.length, 3)
// Completion before open on an automatic recovery, with an old socket also reporting.
update(sockets[1], { receivedPendingNotifications: true })
assert.equal(account.diagnostics().caught_up, false)
update(sockets[2], { receivedPendingNotifications: true })
assert.equal(account.diagnostics().caught_up, false)
update(sockets[2], { connection: "open" })
assert.equal(account.diagnostics().caught_up, true)
await flush()
assert.equal(account.status().health.failures, 0)
assert.equal((await send()).deduplicated, true)
assert.equal(sends, 1)
const image = {
  to: jid,
  kind: "auto",
  mimetype: "image/png",
  data: Uint8Array.of(1, 2, 3),
  fileName: "test.png",
  idempotencyKey: "upload",
}
const uploadsAtStart = uploads
const photos = await Promise.all([
  account.sendAttachment(image),
  account.sendAttachment({
    ...image,
    kind: "image",
    idempotencyKey: "upload-fresh",
    fileName: "changed.png",
  }),
  account.sendAttachment({ ...image, idempotencyKey: undefined }),
])
assert.equal(photos.filter((r) => !r.deduplicated).length, 1)
assert.equal(new Set(photos.map((r) => r.id)).size, 1)
assert.equal(uploads, uploadsAtStart + 1)
assert.equal((await account.sendAttachment(image)).deduplicated, true)
await assert.rejects(
  account.sendAttachment({ ...image, data: Uint8Array.of(4, 5, 6) }),
  /different recipient or message/,
)
await assert.rejects(
  account.sendAttachment({ ...image, caption: "another" }),
  /different recipient or message/,
)
await assert.rejects(
  account.sendAttachment({ ...image, to: "567@lid" }),
  /different recipient or message/,
)
await assert.rejects(account.send({ to: "Customer 123456789", text: "test" }), /Choose one chat/)
await assert.rejects(account.send({ to: jid, text: "  " }), /Enter a message/)
storage.sql.exec(
  "INSERT INTO sent (request_key,message_id,sent_at) VALUES ('legacy','sent-old',?)",
  Math.floor(now / 1000),
)
await assert.rejects(
  account.send({ to: jid, text: "legacy", idempotencyKey: "legacy" }),
  /before request verification/,
)
assert.equal(sends, 2)
const conflicting = await Promise.allSettled(
  ["test A", "test B"].map((text) => account.send({ to: jid, text, idempotencyKey: "conflict" })),
)
assert.equal(conflicting.filter((sendResult) => sendResult.status === "fulfilled").length, 1)
assert.equal(
  conflicting.filter(
    (sendResult) =>
      sendResult.status === "rejected" && sendResult.reason.code === "idempotency_conflict",
  ).length,
  1,
)
assert.equal(sends, 3)
const { assistantCheck } = await import("./assistant-check.mjs")
await assistantCheck(
  account,
  storage,
  () => ({ sends, receipts, uploads }),
  () => {
    dropNextReply = true
  },
  () => ({ aiVoices, aiImages, aiDocuments, audioDownloads }),
  () => {
    reconnectOnAudio = true
  },
)
const { Boom } = await import("@oxidezap/baileyrs/lib/Utils/boom.js")
storage.sql.exec(
  "INSERT INTO messages(chat_jid,id,from_me,sent_at,kind,text) VALUES ('1@lid','m',0,123,'text','local test')",
)
update(sockets[2], {
  connection: "close",
  lastDisconnect: { error: new Boom("device unlinked", { statusCode: 401 }) },
})
await flush()
assert.equal(account.status().linked, false)
assert.equal(account.status().state, "logged_out")
assert.equal(account.diagnostics().operations.totals.unlinks, 1)
assert.equal(account.diagnostics().caught_up, false)
const persisted = account.diagnostics().last_sync_at
assert(persisted)
const restarted = new WhatsAppAccount(ctx, env)
await flush()
assert.equal(restarted.diagnostics().last_sync_at, persisted)
assert.equal(restarted.diagnostics().caught_up, false)
assert.equal(restarted.diagnostics().sync_state, "unlinked")
assert.deepEqual(restarted.diagnostics().operations.totals, account.diagnostics().operations.totals)
assert.equal(account.status().owner, jid)
assert.equal((await account.overview()).archive.messages, 1)
await fire()
assert.equal(alarm, null)
assert.equal(sockets.length, 3)
console.log(
  "Legacy link, socket timeout, stale callback, recovery, concurrent sends, media retries and explicit unlink checks passed",
)
