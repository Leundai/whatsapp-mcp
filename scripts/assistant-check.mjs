// Run by recovery.mjs against a simulated socket, the actual MCP server and SQLite.
import assert from "node:assert/strict"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { createServer } from "../src/mcp/server.ts"
import { Archive } from "../src/store/archive.ts"
import { encodeRaw } from "../src/whatsapp/raw.ts"
import { checkMediaClient } from "./media-client.mjs"

export async function assistantCheck(
  account,
  storage,
  counters,
  loseReply,
  aiCounts,
  interruptAudio,
) {
  const chat = "501@lid"
  const archive = new Archive(storage)
  const now = Math.floor(Date.now() / 1000) - 60
  const message = (id, text, data = {}) => ({
    chatJid: chat,
    id,
    text,
    kind: "text",
    sentAt: now,
    senderJid: chat,
    fromMe: false,
    quotedId: null,
    mentions: [],
    forwarded: false,
    raw: null,
    media: null,
    ...data,
  })
  const photo = message("p", "test image", {
    kind: "image",
    media: { mimetype: "image/png", bytes: 3 },
    raw: encodeRaw({
      key: { id: "p", remoteJid: chat, fromMe: false },
      message: { imageMessage: { mimetype: "image/png", fileLength: 3 } },
    }),
  })
  archive.saveMessages([
    message("a", "private local quote", { fromMe: true, sentAt: now - 40 }),
    message("b", "details"),
    photo,
    message("c", "older text"),
    message("d", "local question", { quotedId: "a" }),
  ])
  archive.saveChats([{ jid: chat, unreadCount: 4 }])
  const server = createServer(account, {
    accountId: "fixture",
    endpoint: "https://example.org/mcp",
    timeZone: "UTC",
    record: (activity) => account.recordTool(activity),
    discovered: () => account.recordDiscovery(),
    reviewOnly: false,
    webhookTools: "read",
  })
  const [client, transport] = InMemoryTransport.createLinkedPair()
  await server.connect(transport)
  let rpcId = 0
  const request = async (method, params) => {
    const sent = ++rpcId
    const reply = Promise.withResolvers()
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MCP transports have one callback and no EventTarget API.
    client.onmessage = (envelope) => {
      if (envelope.id === sent) reply.resolve(envelope)
    }
    await client.send({ jsonrpc: "2.0", method, params, id: sent })
    return reply.promise
  }
  const tool = (name, args = {}) => request("tools/call", { name, arguments: args })
  const call = async (name, args) => {
    const { result, error } = await tool(name, args)
    assert(!error, error?.message)
    assert(!result.isError, result.content[0].text)
    return (
      result.structuredContent ?? JSON.parse(result.content.find((c) => c.type === "text").text)
    )
  }
  try {
    await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "qa", version: "1" },
    })
    const tools = (await request("tools/list", {})).result.tools
    assert(!tools.some((t) => t.name === "mark_as_read"))
    const denied = await tool("mark_as_read", { chat })
    assert(denied.error || denied.result.isError)
    const start = counters()
    const brief = await call("get_inbox_brief", { messages_per_chat: 2 })
    assert.equal(brief.chats[0].latest_previously_shown_at, null)
    assert.equal(brief.chats[0].unread, 4)
    assert.equal(brief.caught_up, true)
    assert(brief.last_sync_at)
    assert.equal(brief.sync_state, "current")
    assert.equal((await call("get_status")).last_sync_at, brief.last_sync_at)
    const history = await call("get_assistant_reviews", { unread_only: true })
    assert.deepEqual(
      history.messages.map((m) => m.message_id),
      ["d", "c"],
    )
    assert.equal(
      (await call("get_inbox_brief")).chats[0].latest_previously_shown_at,
      history.messages[0].shown_at,
    )
    const newest = await call("get_messages", { chat, limit: 2 })
    assert.equal(newest.includes_latest, true)
    assert.equal(newest.latest_message_id, "d")
    assert.equal(newest.next_before_message_id, "c")
    const prior = await call("get_messages", {
      chat,
      before_message_id: newest.next_before_message_id,
      limit: 3,
    })
    assert.equal(prior.includes_latest, false)
    assert.equal(prior.next_before_message_id, null)
    assert.deepEqual(
      [...prior.messages, ...newest.messages].map((m) => m.id),
      ["a", "b", "p", "c", "d"],
    )
    const context = await call("get_message_context", { chat, message_id: "d", around: 1 })
    assert.equal(context.quoted_preview.preview, "private local quote")
    assert.equal((await call("search_messages", { query: "question" })).results[0].id, "d")
    assert.equal((await call("get_follow_ups")).chats[0].unread, 4)
    assert.equal((await call("get_follow_ups", { already_read_only: true })).chats.length, 0)
    assert.equal((await call("view_media", { chat, message_id: "p" })).image, "original")
    assert.equal((await call("get_attachment", { chat, message_id: "p" })).bytes, 3)
    const seen = await call("get_assistant_reviews", { chat })
    assert.equal(seen.messages.length, 5)
    assert.equal(seen.messages.find((m) => m.message_id === "p").via, "media")
    const details = await call("get_diagnostics")
    assert(!JSON.stringify(details).includes(chat))
    assert(!JSON.stringify(details).includes("local quote"))
    assert.equal(details.read_receipts, false)
    assert.equal(details.operations.daily, undefined)
    assert.equal(details.usage.ai.image_jobs, 0)
    assert.equal(details.usage.ai.estimated_neurons, 0)
    const daily = await call("get_diagnostics", { include_daily: true })
    assert(daily.operations.daily.length > 0)
    assert.equal(daily.operations.days, 30)
    assert.equal(daily.operations.timezone, "UTC")
    assert(!JSON.stringify(daily).includes("sample photo"))
    assert(!JSON.stringify(daily).includes("local question"))
    assert.equal(archive.getChat(chat).unreadCount, 4)
    assert.deepEqual(counters(), start)
    archive.saveMessages([message("changed", "a later question")])
    const stale = await tool("send_message", {
      to: chat,
      text: "draft",
      expected_latest_id: newest.latest_message_id,
      idempotency_key: "guard",
    })
    assert(stale.result.isError)
    assert.equal(stale.result.structuredContent.code, "chat_changed")
    assert.match(stale.result.content[0].text, /Draft not sent/)
    assert.equal((await call("get_send_status", { idempotency_key: "guard" })).status, "not_found")
    for (const [name, args] of [
      ["send_attachment", { to: chat, data_base64: "AQID", mime_type: "image/png" }],
      ["forward_attachment", { chat, message_id: "p", to: chat }],
    ]) {
      const refused = await tool(name, { ...args, expected_latest_id: "d" })
      assert(refused.result.isError)
      assert.match(refused.result.content[0].text, /Draft not sent/)
    }
    assert.deepEqual(counters(), start)
    const draft = {
      to: chat,
      text: "draft",
      expected_latest_id: "changed",
      idempotency_key: "guard",
    }
    const sent = await call("send_message", draft)
    assert.equal(sent.deduplicated, false)
    assert.equal(
      (await call("get_send_status", { send_reference: sent.send_reference })).id,
      sent.id,
    )
    archive.saveMessages([message("another", "later still")])
    assert.equal((await call("send_message", draft)).deduplicated, true)
    for (const change of [{ text: "wrong text" }, { to: "502@lid" }, { reply_to: "b" }]) {
      const refused = await tool("send_message", { ...draft, ...change })
      assert(refused.result.isError)
      assert.match(refused.result.content[0].text, /different recipient or message/)
      assert.equal(refused.result.structuredContent.code, "idempotency_conflict")
    }
    archive.applyRevoke(chat, "another")
    const removed = await tool("send_message", {
      to: chat,
      text: "test",
      expected_latest_id: "another",
    })
    assert(removed.result.isError)
    const quote = await tool("send_message", { to: chat, text: "test", reply_to: "another" })
    assert(quote.result.isError)
    assert.equal(counters().sends, start.sends + 1)
    storage.sql.exec(
      "UPDATE send_attempts SET recorded_at=recorded_at-180000 WHERE ref=?",
      sent.send_reference,
    )
    assert.equal(
      (await call("send_message", { ...draft, idempotency_key: "draft-retry" })).duplicate_reason,
      "same_draft",
    )
    for (const [name, args] of [
      [
        "send_attachment",
        { to: chat, data_base64: "AQID", mime_type: "image/png", caption: "a photo" },
      ],
      [
        "send_attachment",
        { to: chat, data_base64: "AQID", mime_type: "application/pdf", file_name: "one.pdf" },
      ],
      ["forward_attachment", { chat, message_id: "p", to: "900@lid" }],
    ]) {
      const k = crypto.randomUUID()
      const upload = await call(name, { ...args, idempotency_key: k })
      assert(!upload.deduplicated)
      assert.equal((await call(name, args)).id, upload.id)
      assert.equal(
        (await call(name, { ...args, idempotency_key: k + "-alias" })).duplicate_reason,
        "same_content",
      )
      assert.equal((await call("get_send_status", { idempotency_key: k + "-alias" })).id, upload.id)
    }
    assert.equal(counters().sends, start.sends + 4)
    assert.equal(counters().uploads, start.uploads + 2)
    loseReply()
    const dropped = { to: chat, text: "dropped reply", idempotency_key: "loss" }
    const timeout = await tool("send_message", dropped)
    assert(timeout.result.isError)
    assert.equal(timeout.result.structuredContent.code, "send_unknown")
    assert.equal(timeout.result.structuredContent.retry_automatically, false)
    assert.match(timeout.result.content[0].text, /get_send_status/)
    assert(!JSON.stringify(timeout).includes("fixture socket"))
    const unknown = await call("get_send_status", { idempotency_key: "loss" })
    assert.equal(unknown.status, "unknown")
    assert.equal(unknown.send_reference, timeout.result.structuredContent.send_reference)
    assert(
      (await tool("send_message", { ...dropped, idempotency_key: "retry-loss" })).result.isError,
    )
    assert.equal(
      (await call("get_send_status", { idempotency_key: "retry-loss" })).send_reference,
      unknown.send_reference,
    )
    assert.equal(counters().sends, start.sends + 5)
    assert.equal((await call("get_diagnostics")).sends.unknown_24h, 1)
    assert.equal(counters().receipts, 0)
    assert.equal(archive.getChat(chat).unreadCount, 4)
    for (const id of ["voice-a", "voice-b", "voice-c"]) {
      const mp3 = id === "voice-a"
      const mimetype = mp3 ? "audio/mpeg" : "audio/ogg; codecs=opus"
      archive.saveMessages([
        message(id, null, {
          kind: mp3 ? "audio" : "voice",
          sentAt: now + 10,
          media: { mimetype, bytes: 3, seconds: 15 },
          raw: encodeRaw({
            key: { id, remoteJid: chat, fromMe: false },
            message: {
              audioMessage: {
                mimetype,
                ptt: !mp3,
                fileLength: 3,
                seconds: 15,
              },
            },
          }),
        }),
      ])
    }
    const voiceA = { chat, message_id: "voice-a" }
    const scan = await call("get_messages", { chat, limit: 3 })
    assert(scan.messages.every((m) => m.transcript_status === "not_requested"))
    assert.equal(scan.skipped_audio, 3)
    assert.match(scan.audio_hint, /view_media/)
    const surrounding = await call("get_message_context", voiceA)
    assert(
      surrounding.messages
        .filter((m) => m.kind === "voice" || m.kind === "audio")
        .every((m) => m.transcript_status === "not_requested"),
    )
    await call("get_inbox_brief")
    assert.deepEqual(aiCounts(), { aiVoices: 0, aiImages: 0, aiDocuments: 0, audioDownloads: 0 })
    await checkMediaClient({ account, archive, chat, message, aiCounts, counters })
    const voice = await call("view_media", voiceA)
    assert.equal(voice.message.transcript, "sample transcript")
    assert.equal(
      (await call("get_messages", { chat, limit: 3 })).messages[0].transcript,
      "sample transcript",
    )
    assert.deepEqual(aiCounts(), { aiVoices: 1, aiImages: 1, aiDocuments: 1, audioDownloads: 4 })
    interruptAudio()
    const batch = await call("get_messages", { chat, limit: 3, transcribe: true })
    assert.equal(batch.caught_up, false)
    assert.equal(batch.sync_state, "interrupted")
    assert.match(batch.warning, /before drafting/)
    const recovered = await call("get_messages", { chat, limit: 3 })
    assert.equal(recovered.caught_up, true)
    assert.equal(recovered.sync_state, "current")
    assert.notEqual(recovered.last_sync_at, batch.last_sync_at)
    assert(batch.messages.every((m) => m.transcript === "sample transcript"))
    assert(!("audio_hint" in batch))
    await call("get_message_context", { ...voiceA, transcribe: true })
    assert.deepEqual(aiCounts(), { aiVoices: 3, aiImages: 1, aiDocuments: 1, audioDownloads: 6 })
    const after = await call("get_diagnostics", { include_daily: true })
    assert.equal(after.usage.ai.voice_seconds, 48)
    assert.equal(after.usage.ai.voice_jobs, 3)
    assert.equal(after.usage.ai.estimated_neurons, 76)
    assert(!JSON.stringify(after).includes("sample transcript"))
    // The hard stop for new inference must not suppress old text or the image itself.
    storage.sql.exec("UPDATE operations_daily SET estimated_neurons=9000")
    storage.sql.exec("UPDATE messages SET transcript=NULL WHERE chat_jid=? AND id='voice-c'", chat)
    storage.sql.exec("UPDATE messages SET description=NULL WHERE chat_jid=? AND id='p'", chat)
    const originalVoice = await call("get_attachment", {
      chat,
      message_id: "voice-c",
      mode: "original",
    })
    assert.equal(originalVoice.mime_type, "audio/ogg")
    assert.equal(originalVoice.transcript_status, undefined)
    const limitedVoice = await call("get_attachment", { chat, message_id: "voice-c" })
    assert.equal(limitedVoice.mime_type, "audio/ogg")
    assert.equal(limitedVoice.transcript_status, "unavailable")
    assert.match(limitedVoice.transcript_error, /local AI budget/)
    assert.equal(limitedVoice.if_unreadable, undefined)
    const held = await call("view_media", { chat, message_id: "voice-c" })
    assert.equal(held.message.transcript_status, "unavailable")
    assert.match(held.message.transcript_error, /local AI budget/)
    const limitedImage = await call("view_media", { chat, message_id: "p" })
    assert(limitedImage.image)
    const blockedImage = await call("view_media", { chat, message_id: "p", mode: "text" })
    assert.equal(blockedImage.image, undefined)
    assert.match(blockedImage.description_error, /local AI budget/)
    const cached = await call("view_media", voiceA)
    assert.equal(cached.message.transcript, "sample transcript")
    assert.equal((await call("get_diagnostics")).usage.ai.limited, 3)
    assert.equal(aiCounts().aiVoices, 3)
    assert.equal(aiCounts().aiImages, 1)
    assert.equal(counters().receipts, 0)
    assert.equal(archive.getChat(chat).unreadCount, 4)
    console.log(
      "MCP quick scans made zero model calls. One-note and opt-in transcription used the cache.",
    )
    console.log(
      "Mock phone + real MCP and WhatsApp encoding passed. Text, draft, photo, file, forward and lost responses. Zero read receipts.",
    )
  } finally {
    await client.close()
    archive.deleteChats([chat])
  }
}
