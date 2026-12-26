// Real client, Streamable HTTP, Worker handler, simulated phone. The client
// below is a stand-in for Dot. It cannot verify how a particular host renders.
import assert from "node:assert/strict"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { serveMcp } from "../src/mcp/handler.ts"
import { downloadAttachment } from "../src/mcp/attachments.ts"
import { encodeRaw } from "../src/whatsapp/raw.ts"

export async function checkMediaClient({ account, archive, chat, message, aiCounts, counters }) {
  const before = counters()
  const activity = []
  const endpoint = "https://local.invalid/accounts/mock/mcp"
  // Expose only the two read methods, like an RPC stub. No real network.
  const stub = {
    viewMedia: (...args) => account.viewMedia(...args),
    getAttachment: (...args) => account.getAttachment(...args),
    recordTool: async (row) => {
      activity.push(row)
      account.recordTool(row)
    },
    recordDiscovery: async () => account.recordDiscovery(),
  }
  const tasks = []
  const env = { ACCOUNT: { getByName: () => stub }, TIMEZONE: "UTC", WEBHOOK_TOOLS: "off" }
  const ctx = { waitUntil: (work) => tasks.push(work) }
  const client = new Client({ name: "mock-dot", version: "1" })
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    fetch: (input, init) => {
      const request = new Request(input, init)
      assert.equal(request.url, endpoint)
      return serveMcp(request, env, ctx, "mock", false, true)
    },
  })
  const doc = (id, viewOnce = false) => {
    const media = { fileName: "note.pdf", mimetype: "application/pdf", bytes: 3 }
    const content = { documentMessage: { ...media, fileLength: 3 } }
    const raw = encodeRaw({
      key: { remoteJid: chat, id, fromMe: false },
      message: viewOnce ? { viewOnceMessageV2: { message: content } } : content,
    })
    return message(id, null, { kind: "document", media, raw })
  }
  archive.saveMessages([
    doc("pdf"),
    doc("once", true),
    doc("gone"),
    doc("mid-flight"),
    doc("mid-text"),
    doc("mid-original"),
  ])
  archive.applyRevoke(chat, "gone")
  try {
    await client.connect(transport)
    const { tools } = await client.listTools()
    assert(!tools.some((tool) => tool.name === "send_message" || tool.name === "mark_as_read"))
    assert.equal(
      tools.find((t) => t.name === "view_media").inputSchema.properties.mode.default,
      "auto",
    )
    const open = (message_id, mode) =>
      client.callTool({ name: "view_media", arguments: { chat, message_id, mode } })
    const attachment = (message_id, mode) =>
      client.callTool({ name: "get_attachment", arguments: { chat, message_id, mode } })
    assert.equal(
      tools.find((t) => t.name === "get_attachment").inputSchema.properties.mode.default,
      "auto",
    )
    // The explicit original and its authenticated link must not use inference.
    const raw = await attachment("voice-a", "original")
    const rawDetails = JSON.parse(raw.content[0].text)
    assert.equal(rawDetails.transcript, undefined)
    assert.equal(rawDetails.file_name, "audio.mp3")
    assert.equal(raw.content[1].type, "audio")
    assert.equal(raw.content[1].mimeType, "audio/mpeg")
    const download = await downloadAttachment(
      new Request(rawDetails.download_url),
      env,
      "mock",
      true,
    )
    assert.equal(download.headers.get("cache-control"), "private, no-store")
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), Uint8Array.of(1, 2, 3))
    assert.equal(aiCounts().aiVoices, 0)
    assert.equal(aiCounts().audioDownloads, 2)

    // Reproduce a host that issues these together and never follows a hint.
    const batch = await Promise.all(["voice-a", "p", "pdf"].map((id) => attachment(id)))
    assert.deepEqual(
      batch.filter((result) => result.isError).map((r) => r.content[0].text),
      [],
    )
    const text = JSON.parse(batch[0].content.find((block) => block.type === "text").text)
    assert.equal(text.transcript, "sample transcript")
    assert.equal(text.transcript_status, "ready")
    assert.equal(text.if_unreadable, undefined)
    assert.deepEqual(batch[0].structuredContent, text)
    assert(!JSON.stringify(text).includes("AQID"))
    assert.deepEqual(batch[0].content[1], raw.content[1])
    assert.equal(aiCounts().aiVoices, 1)
    assert.equal(aiCounts().audioDownloads, 3)
    assert.deepEqual(
      activity.filter((row) => row.audio_status).map((row) => row.audio_status),
      ["original", "ready"],
    )
    // A client rejecting the entire mixed response can request only text.
    // Both paths must reuse that same conversion.
    for (const mode of [undefined, "text"]) {
      const response = await open("voice-a", mode)
      assert.deepEqual(
        response.content.map((b) => b.type),
        ["text"],
      )
      assert.equal(response.structuredContent.message.transcript, text.transcript)
      assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent)
    }
    assert.equal((await attachment("voice-a")).structuredContent.transcript, text.transcript)
    const fallbacks = []
    for (const [id, type, mime, expected, original] of [
      ["p", "image", "image/png", "sample photo", batch[1]],
      ["pdf", "resource", "application/pdf", "Sample document text", batch[2]],
    ]) {
      for (const name of ["view_media", "get_attachment"]) {
        const response = name === "view_media" ? await open(id) : original
        assert(!response.isError)
        assert.equal(response.content.length, 2)
        const [info, file] = response.content
        assert.equal(info.type, "text")
        assert(!info.text.includes("AQID"))
        assert(!info.text.includes(expected))
        const meta = JSON.parse(info.text)
        assert.equal(file.type, type)
        assert.equal(file.mimeType ?? file.resource.mimeType, mime)
        assert.equal(file.data ?? file.resource.blob, "AQID")
        if (type === "resource")
          assert.match(file.resource.uri, /^whatsapp:\/\/attachment\/.+\/note\.pdf$/)
        assert.deepEqual(meta.if_unreadable, {
          name: "view_media",
          arguments: { chat, message_id: id, mode: "text" },
        })
        if (name === "view_media") {
          assert(!meta.download_url)
          fallbacks.push([meta.if_unreadable, expected])
        } else {
          assert.equal(meta.file_name, { p: "image.png", pdf: "note.pdf" }[id])
          assert.equal(new URL(meta.download_url).pathname, "/accounts/mock/mcp/attachment")
        }
      }
    }
    assert.deepEqual(aiCounts(), { aiVoices: 1, aiImages: 0, aiDocuments: 0, audioDownloads: 4 })
    // Drop all binary blocks. Follow only the machine-readable fallback, then
    // repeat it to prove that cached results do not start new conversions.
    for (const [request, expected] of fallbacks) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await client.callTool(request)
        assert(!response.isError)
        assert.deepEqual(
          response.content.map((b) => b.type),
          ["text"],
        )
        const details = JSON.parse(response.content[0].text)
        assert.equal(details.if_unreadable, undefined)
        assert.equal(
          details.text ?? details.message.transcript ?? details.message.description,
          expected,
        )
      }
    }
    // These two revocations happen inside the fake phone's download call.
    // Neither text extraction nor a raw download may finish successfully.
    assert((await open("mid-text", "text")).isError)
    assert(
      (
        await client.callTool({
          name: "get_attachment",
          arguments: { chat, message_id: "mid-original" },
        })
      ).isError,
    )
    for (const id of ["gone", "once", "mid-flight"]) {
      for (const result of [
        await open(id),
        await open(id, "text"),
        await client.callTool({ name: "get_attachment", arguments: { chat, message_id: id } }),
      ]) {
        assert(result.isError)
        assert.match(result.content[0].text, /deleted|view-once|cannot open/i)
        assert(!JSON.stringify(result).includes("if_unreadable"))
        assert(result.content.every((b) => b.type === "text"))
      }
    }
    assert.deepEqual(aiCounts(), { aiVoices: 1, aiImages: 1, aiDocuments: 1, audioDownloads: 4 })
    assert(
      !/sample transcript|sample photo|audio\.mp3|@lid|AQID|https:|note\.pdf|voice-a/.test(
        JSON.stringify(activity),
      ),
    )
    assert(activity.some((row) => row.tool === "view_media" && row.audio_status === "ready"))
    assert.equal(archive.getChat(chat).unreadCount, 4)
    assert.deepEqual(counters(), before)
    console.log(
      "Mock Dot opened MP3, image and PDF together. One transcript without a follow-up, text-only audio, unchanged originals, zero sends or receipts.",
    )
  } finally {
    await client.close()
    await Promise.all(tasks)
  }
}
