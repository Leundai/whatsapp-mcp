import { inboxBrief } from "../src/assistant"
import { archivedMessage } from "./archived-message"
import { describe, test, expect } from "bun:test"
import { dropped, opened, initialHealth, restoreLegacyLink } from "../src/recovery"
import {
  AttachmentTransfers,
  MAX_FILE,
  attachmentContent,
  attachmentName,
  inlineType,
  prepareAttachment,
  sendFile,
  bounded,
  publicUrl,
} from "../src/attachments"
import { migrate } from "../src/store/migrations"
import { Archive, MIGRATIONS } from "../src/store/archive"
import { memoryDatabase } from "./memory-database"
import { readAuthConfig } from "../src/auth/config"
import { readWebhookTools } from "../src/webhooks/config"

describe("Installation defaults", () => {
  test("unset webhook settings never grant an assistant management access", () => {
    expect(readWebhookTools(undefined)).toBe("off")
    expect(readWebhookTools("  ")).toBe("off")
    expect(readWebhookTools("manage")).toBe("manage")
  })
  test("missing, short and legacy example passwords fail without echoing private settings", () => {
    for (const SECRET of [undefined, "short", " change-me-to-something-long "]) {
      expect(readAuthConfig({ AUTH_MODE: "oauth", SECRET })).toContain("Set SECRET")
    }
    const unique = crypto.randomUUID()
    expect(readAuthConfig({ AUTH_MODE: unique, SECRET: unique })).not.toContain(unique)
    expect(readAuthConfig({ AUTH_MODE: "oauth", SECRET: unique })).toEqual({
      mode: "oauth",
      secret: unique,
    })
  })
})

describe("Connector upgrade", () => {
  test("the live 2.3 archive upgrades in place without changing chat flags or old sends", () => {
    const db = memoryDatabase()
    const current = MIGRATIONS.findIndex((step) => step.includes("CREATE TABLE assistant_reviews"))
    expect(current).toBe(39)
    migrate(db, "archive", MIGRATIONS.slice(0, current))
    db.sql.exec(
      "INSERT INTO chats (jid,last_message_at,unread_count,archived,pinned) VALUES ('901@lid',555,23,1,1)",
    )
    db.sql.exec(
      "INSERT INTO messages (chat_jid,id,from_me,sent_at,kind,text,description,quoted_sender) VALUES ('901@lid','m',0,555,'image','sample','picture','902@lid')",
    )
    db.sql.exec("INSERT INTO sent VALUES ('old-key','m',?)", Math.floor(Date.now() / 1000))
    const before = db.sql.exec("SELECT * FROM chats").toArray()
    const archive = new Archive(db)
    expect(archive.findSend("old-key", 120)).toEqual({ message_id: "m", request_hash: null })
    expect(archive.searchMessages({ query: "picture", limit: 5 })[0]).toMatchObject({
      id: "m",
      description: "picture",
      quotedSenderJid: "902@lid",
    })
    expect(db.sql.exec("SELECT * FROM assistant_reviews").toArray()).toEqual([])
    archive.recordReviews([{ chatJid: "901@lid", id: "m" }], "preview", Date.now())
    const reopened = new Archive(db)
    expect(reopened.lastReviewed("901@lid", "m", Date.now())).toBeTruthy()
    expect(db.sql.exec("SELECT * FROM chats").toArray()).toEqual(before)
  })
  test("the old message schema upgrades twice without losing archive data or deduplication", () => {
    const db = memoryDatabase()
    const firstMediaStep = MIGRATIONS.findIndex((sql) => sql.includes("ADD COLUMN transcript"))
    expect(firstMediaStep).toBe(18)
    migrate(db, "archive", MIGRATIONS.slice(0, firstMediaStep))
    db.sql.exec(
      "INSERT INTO messages(chat_jid,id,from_me,sent_at,kind,text) VALUES ('1@lid','m',0,123,'text','receipt')",
    )
    db.sql.exec("INSERT INTO sent VALUES ('key','m',?)", Math.floor(Date.now() / 1000))
    for (let i = 0; i < 2; i++) {
      const archive = new Archive(db)
      expect(archive.getMessage("1@lid", "m")?.text).toBe("receipt")
      expect(archive.findSend("key", 120)).toEqual({ message_id: "m", request_hash: null })
      expect(
        db.sql.exec("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'receipt'").toArray(),
      ).toHaveLength(1)
    }
  })
  test("a registered legacy device is restored once and explicit logout wins", async () => {
    const kv = new Map<string, unknown>([["wants_connection", true]])
    const storage = { get: (k: string) => kv.get(k), put: (k: string, v: unknown) => kv.set(k, v) }
    expect(await restoreLegacyLink(storage, async () => null)).toBe(false)
    expect(await restoreLegacyLink(storage, async () => "a")).toBe(true)
    expect(kv.get("owner")).toBe("a")
    expect(await restoreLegacyLink(storage, async () => "b")).toBe(false)
    kv.set("linked", false)
    expect(await restoreLegacyLink(storage, async () => "a")).toBe(false)
    kv.delete("linked")
    expect(await restoreLegacyLink(storage, async () => "b")).toBe(false)
    kv.set("wants_connection", false)
    expect(await restoreLegacyLink(storage, async () => "a")).toBe(false)
  })
  test("retry intervals are bounded and reset after recovery", () => {
    let health = dropped(initialHealth, 408, 100, 0)
    expect(health.retryAt).toBe(2100)
    for (let i = 0; i < 10; i++) health = dropped(health, "timeout", 100, 0.5)
    expect(health.retryAt).toBe(60600)
    expect(opened(health, 80000)).toMatchObject({
      lastDrop: 100,
      lastOpen: 80000,
      retryAt: null,
      failures: 0,
    })
  })
})

describe("Dot files", () => {
  test("queued reads are bounded, ordered and released after errors, sends never wait", async () => {
    const transfers = new AttachmentTransfers()
    const active = Promise.withResolvers<void>()
    const order: string[] = []
    const start = transfers.run("read", () => active.promise)
    const first = transfers
      .run("read", async () => {
        order.push("first")
        throw new Error("revoked")
      })
      .catch((error: Error) => error.message)
    const second = transfers.run("read", async () => order.push("second"))
    const third = transfers.run("read", async () => order.push("third"))
    const extra = async () => order.push("unexpected")
    expect(await transfers.run("read", extra).catch((error: Error) => error.message)).toContain(
      "Too many",
    )
    expect(await transfers.run("send", extra).catch((error: Error) => error.message)).toContain(
      "idempotency",
    )
    expect(order).toEqual([])
    active.resolve()
    await Promise.all([start, second, third])
    expect(await first).toBe("revoked")
    await transfers.run("send", async () => order.push("send"))
    expect(order).toEqual(["first", "second", "third", "send"])
  })

  test("a timed-out reader cannot start a late transfer or stall the next one", async () => {
    const transfers = new AttachmentTransfers(5)
    const active = Promise.withResolvers<void>()
    const start = transfers.run("send", () => active.promise)
    let reads = 0
    const read = async () => ++reads
    expect(await transfers.run("read", read).catch((error: Error) => error.message)).toContain(
      "timed out",
    )
    active.resolve()
    await start
    expect(await transfers.run("read", read)).toBe(1)
  })

  test("native media uses a narrow MIME list and preserves usable filenames", () => {
    for (const type of [
      "audio/ogg; codecs=opus",
      "Audio/MPEG",
      "audio/wav",
      "audio/mp4",
      "audio/aac",
    ])
      expect(inlineType(type)).toBe("audio")
    for (const type of ["image/jpeg", "image/png", "image/webp", "image/gif"])
      expect(inlineType(type)).toBe("image")
    expect(inlineType(" application/PDF ; version=1.7")).toBe("pdf")
    for (const type of ["audio/unknown", "image/svg+xml", "text/html", "application/pdf.exe", ""])
      expect(inlineType(type)).toBeNull()
    expect(attachmentName(null, "voice", "audio/ogg; codecs=opus")).toBe("voice.ogg")
    expect(attachmentName("   ", "document", "application/pdf")).toBe("document.pdf")
    expect(attachmentName("report 2.pdf", "document", "application/pdf")).toBe("report 2.pdf")
    expect(attachmentName("../unsafe\n.mp3", "audio", "audio/mpeg")).toBe(".._unsafe_.mp3")
  })

  test("a photo uses the upload path, originals can be documents, and invalid voice fails", async () => {
    const file = await prepareAttachment(
      sendFile.parse({ to: "1@lid", data_base64: "YWJj", mime_type: "image/jpeg" }),
    )
    expect(attachmentContent(file)).toHaveProperty("image")
    expect(attachmentContent({ ...file, kind: "document" })).toHaveProperty("document")
    expect(() => attachmentContent({ ...file, kind: "voice" })).toThrow("Opus")
    expect(sendFile.safeParse({ to: "1@lid" }).success).toBe(false)
  })
  test("streaming enforces the total limit", async () => {
    const message = await bounded(chunks()).then(
      () => "",
      (error: Error) => error.message,
    )
    expect(message).toContain("8 MiB")
    expect(() => publicUrl("http://files.example.org/test")).toThrow()
    expect(publicUrl("https://files.example.org/test").hostname).toBe("files.example.org")
  })
})

async function* chunks() {
  yield new Uint8Array(MAX_FILE)
  yield new Uint8Array(1)
}

describe("assistant context", () => {
  test("inbox previews are paged, omit deleted text and preserve unread counts", () => {
    const archive = new Archive(memoryDatabase())
    const chatJid = "1@lid"
    const rows = [
      { id: "1", sentAt: 100, text: "the older text" },
      { id: "2", sentAt: 101, text: "x".repeat(350) },
      { id: "3", sentAt: 102, text: "deleted secret" },
    ]
    archive.saveMessages(
      rows.map((row) => ({
        ...row,
        chatJid,
        fromMe: false,
        senderJid: chatJid,
        kind: "text",
        quotedId: null,
        mentions: [],
        forwarded: false,
        media: null,
        raw: null,
      })),
    )
    archive.applyRevoke(chatJid, "3")
    archive.saveChats([
      { jid: chatJid, unreadCount: 3, pinned: true },
      { jid: "2@lid", unreadCount: 2 },
      { jid: "3@lid", archived: true, unreadCount: 2 },
      { jid: "4@lid", unreadCount: 0 },
    ])
    const opts = {
      type: "direct",
      unread_only: true,
      offset: 0,
      limit: 1,
      messages_per_chat: 2,
    } as const
    const result = inboxBrief(archive, opts, "UTC")
    expect(result.next_offset).toBe(1)
    const messages = result.chats[0]?.messages
    expect(messages?.map((m) => m.message_id)).toEqual(["2", "3"])
    expect(messages?.[0]?.preview?.length).toBe(220)
    expect(messages?.[1]?.deleted).toBe(true)
    expect(JSON.stringify(result)).not.toContain("deleted secret")
    expect(archive.getChat(chatJid)?.unreadCount).toBe(3)
    expect(inboxBrief(archive, { ...opts, offset: 1 }, "UTC").next_offset).toBeNull()
  })
  test("preview source distinguishes saved transcripts from typed messages", () => {
    const message = archivedMessage("voice", { transcript: "Order  two", quotedFromMe: true })
    const archive = {
      listChats: () => [
        {
          jid: "1@lid",
          name: null,
          type: "direct" as const,
          lastMessageAt: 1,
          phone: null,
          unreadCount: 1,
          archived: false,
          pinned: false,
        },
      ],
      getMessages: () => [message],
    }
    const brief = inboxBrief(
      archive,
      { type: "all", unread_only: true, offset: 0, limit: 3, messages_per_chat: 1 },
      "UTC",
    )
    expect(brief.chats[0]?.messages[0]).toMatchObject({
      preview: "Order two",
      source: "transcript",
      replies_to_me: true,
    })
  })
})
