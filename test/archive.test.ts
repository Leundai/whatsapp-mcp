import { describe, expect, test } from "bun:test"

import { Archive, REVIEW_DAYS, REVIEW_LIMIT, type MessageInput } from "../src/store/archive"
import { followUpBrief, inboxBrief, reviewedMessages } from "../src/assistant"
import { memoryDatabase } from "./memory-database"

const PN = "5511999999999@s.whatsapp.net"
const LID = "123456789@lid"

function message(
  overrides: Partial<MessageInput> & Pick<MessageInput, "chatJid" | "id">,
): MessageInput {
  return {
    fromMe: false,
    senderJid: overrides.chatJid,
    sentAt: 1_791_000_000,
    kind: "text",
    text: "oi",
    quotedId: null,
    mentions: [],
    forwarded: false,
    media: null,
    raw: null,
    ...overrides,
  }
}

const chatMessage = (jid: string, at: number, fromMe = false) =>
  message({ chatJid: jid, id: String(at) + String(fromMe), sentAt: at, fromMe })

describe("conversation review", () => {
  test("page and center messages tied to the same second in archive order", () => {
    const archive = new Archive(memoryDatabase())
    const ids = ["az", "z", "x", "b", "s", "a", "c"]
    archive.saveMessages(
      ids.map((id, index) =>
        message({
          chatJid: LID,
          id,
          sentAt: index === 0 ? 99 : index === 6 ? 101 : 100,
          senderJid: index === 3 ? "2@lid" : LID,
        }),
      ),
    )
    let beforeId: string | undefined
    let seen: string[] = []
    for (let i = 0; i < 5; i++) {
      const page = archive.getMessages({ chatJid: LID, limit: 2, beforeId })
      if (!page.length) break
      beforeId = page[0]?.id
      seen = [...page.map((row) => row.id), ...seen]
    }
    expect(seen).toEqual(ids)
    for (const [i, id] of ids.entries()) {
      expect(archive.getMessageContext(LID, id, 2).map((row) => row.id)).toEqual(
        ids.slice(Math.max(0, i - 2), i + 3),
      )
    }
    expect(
      archive
        .getMessages({ chatJid: LID, limit: 5, beforeId: "a", senderJid: LID, after: 99 })
        .map((row) => row.id),
    ).toEqual(["z", "x", "s"])
    expect(() => archive.getMessages({ chatJid: PN, limit: 2, beforeId: "b" })).toThrow("cursor")
    expect(archive.getMessageContext(PN, "b", 1)).toEqual([])
  })

  test("only suggests recent direct chats where the last visible message was clearly inbound", () => {
    const archive = new Archive(memoryDatabase())
    archive.saveMessages([
      chatMessage(PN, 90),
      chatMessage(LID, 80),
      chatMessage("2@lid", 90),
      chatMessage("2@lid", 91, true),
      chatMessage("3@lid", 89),
      chatMessage("3@lid", 92),
      chatMessage("4@lid", 88),
      chatMessage("5@lid", 90, true),
      chatMessage("5@lid", 90),
      chatMessage("6@lid", 50),
      chatMessage("7@lid", 99),
      chatMessage("8@g.us", 84),
      chatMessage("status@broadcast", 83),
      chatMessage("9@lid", 82),
      { ...chatMessage("10@lid", 82), kind: "unavailable" },
      chatMessage("11@lid", 83),
    ])
    archive.applyRevoke("3@lid", "92false")
    archive.saveChats([
      { jid: "4@lid", archived: true },
      { jid: PN, unreadCount: 1 },
      { jid: LID, pinned: true },
      { jid: "11@lid", lastMessageAt: 100 },
    ])
    const filter = {
      since: 80,
      until: 90,
      limit: 5,
      offset: 0,
      alreadyReadOnly: false,
      self: "9@lid",
    }
    expect(archive.followUps(filter).map((row) => row.jid)).toEqual([LID, PN])
    expect(archive.followUps({ ...filter, offset: 1, limit: 1 }).map((row) => row.jid)).toEqual([
      PN,
    ])
    expect(archive.followUps({ ...filter, alreadyReadOnly: true }).map((row) => row.jid)).toEqual([
      LID,
    ])
    expect(archive.getChat(PN)?.unreadCount).toEqual(1)
  })
})

describe("private assistant review history", () => {
  const all = { unread_only: false, limit: 10, offset: 0 }
  const now = 10000000
  test("separates WhatsApp unread state, earlier previews and new incoming messages", () => {
    const archive = new Archive(memoryDatabase())
    const first = chatMessage(PN, 9500)
    const second = chatMessage(LID, 9300)
    archive.saveMessages([first, second])
    archive.saveChats([{ jid: PN, unreadCount: 4 }])
    archive.recordReviews([first, second, { chatJid: LID, id: "missing" }], "preview", Date.now())
    const brief = { ...all, unread_only: true, type: "all" as const, messages_per_chat: 1 }
    const before = inboxBrief(archive, brief, "UTC")
    expect(before.read_receipts).toBe(false)
    expect(before.chats[0]?.latest_previously_shown_at).toBeTruthy()
    const read = reviewedMessages(archive, { ...all, unread_only: true }, "UTC", Date.now())
    expect(read.messages).toHaveLength(1)
    expect(read.messages[0]).toMatchObject({
      chat_unread: 4,
      via: "preview",
      chat_jid: PN,
      message_id: first.id,
    })
    archive.saveMessages([chatMessage(PN, 9900)])
    expect(inboxBrief(archive, brief, "UTC").chats[0]?.latest_previously_shown_at).toBeNull()
    expect(archive.getChat(PN)?.unreadCount).toBe(4)
    const follow = followUpBrief(
      archive,
      { ...all, days: 1, min_age_minutes: 5, already_read_only: false, messages_per_chat: 2 },
      "UTC",
      null,
      now,
    )
    expect(follow.chats).toHaveLength(1)
    expect(follow.chats[0]?.minutes_since_last_message).toBe(11)
    expect(follow.chats[0]?.chat_jid).toBe(LID)
    expect(reviewedMessages(archive, all, "UTC", Date.now()).messages).toHaveLength(2)
  })
  test("repeats, phone alias merge, paging, later edits, revokes and deletion", () => {
    const archive = new Archive(memoryDatabase())
    const first = chatMessage(PN, 20)
    const second = chatMessage(LID, 30)
    archive.saveMessages([first, second, { ...first, chatJid: LID }])
    archive.recordReviews([first, second], "history", now)
    archive.recordReviews([{ ...first, chatJid: LID }], "media", now - 5)
    archive.recordReviews([first], "search", now + 5)
    archive.learnPair(PN, LID)
    const page = reviewedMessages(archive, { ...all, chat: LID, limit: 1 }, "UTC", now + 10)
    expect(page.messages[0]).toMatchObject({ chat_jid: LID, message_id: first.id, via: "search" })
    expect(page.next_offset).toBe(1)
    expect(
      reviewedMessages(archive, { ...all, offset: 1 }, "UTC", now + 10).messages[0]?.message_id,
    ).toBe(second.id)
    expect(archive.lastReviewed(PN, first.id, now)).toBeNull()
    archive.applyEdit(LID, first.id, "different", [])
    archive.applyRevoke(LID, second.id)
    archive.recordReviews([second], "history", now + 30)
    expect(reviewedMessages(archive, all, "UTC", now + 40).messages).toEqual([])
    archive.recordReviews([{ ...first, chatJid: LID }], "history", now + 50)
    archive.deleteChats([LID])
    expect(archive.lastReviewed(LID, first.id, now + 60)).toBeNull()
  })
  test("bounded retention, purging and no copies of the actual message", () => {
    const db = memoryDatabase()
    const archive = new Archive(db)
    const rows = Array.from({ length: REVIEW_LIMIT + 1 }, (_, i) => ({
      ...chatMessage(LID, i + 1),
      text: "private customer text",
    }))
    archive.saveMessages(rows)
    archive.recordReviews(rows.slice(0, 1), "history", now - 1000)
    archive.recordReviews(rows.slice(1), "preview", now)
    const stored = () => db.sql.exec("SELECT * FROM assistant_reviews").toArray()
    expect(stored()).toHaveLength(REVIEW_LIMIT)
    expect(JSON.stringify(stored())).not.toContain("private customer text")
    expect(archive.lastReviewed(LID, "1false", now)).toBeNull()
    const expired = now + REVIEW_DAYS * 86400000 + 1
    expect(reviewedMessages(archive, all, "UTC", expired).messages).toEqual([])
    archive.pruneReviews(expired)
    expect(stored()).toHaveLength(0)
    archive.recordReviews(rows.slice(0, 2), "preview", expired)
    archive.clear()
    expect(stored()).toHaveLength(0)
  })
})

describe("identity", () => {
  test("a phone JID resolves to the LID once they are known to be one person", () => {
    const archive = new Archive(memoryDatabase())
    expect(archive.canonical(PN)).toBe(PN)
    archive.learnPair(PN, LID)
    expect(archive.canonical(PN)).toBe(LID)
    expect(archive.canonical(LID)).toBe(LID)
  })

  test("learning the pair moves chat, messages, reactions and names from the phone JID to the LID", () => {
    const archive = new Archive(memoryDatabase())
    archive.saveMessages([message({ chatJid: PN, id: "A" })])
    archive.saveReaction(PN, "A", PN, "👍", 1_000)
    archive.learnNames(PN, [{ source: "contact", name: "Ada Lovelace" }])
    archive.learnPair(PN, LID)

    expect(archive.getChat(PN)).toBeNull()
    expect(archive.getChat(LID)).toMatchObject({ name: "Ada Lovelace", phone: "+5511999999999" })
    const [moved] = archive.getMessages({ chatJid: LID, limit: 10 })
    expect(moved).toMatchObject({
      chatJid: LID,
      senderJid: LID,
      senderName: "Ada Lovelace",
      reactions: [{ emoji: "👍", senderJid: LID }],
    })
  })

  test("the same message stored under both JIDs ends up once", () => {
    const archive = new Archive(memoryDatabase())
    archive.saveMessages([message({ chatJid: PN, id: "A" }), message({ chatJid: LID, id: "A" })])
    archive.learnPair(PN, LID)
    expect(archive.getMessages({ chatJid: LID, limit: 10 })).toHaveLength(1)
    expect(archive.stats().chats).toBe(1)
  })

  test("names learned under the phone JID after the pair land on the LID", () => {
    const archive = new Archive(memoryDatabase())
    archive.learnPair(PN, LID)
    archive.learnNames(PN, [{ source: "contact", name: "Ada Lovelace" }])
    expect(archive.getPerson(PN)).toMatchObject({ jid: LID, name: "Ada Lovelace" })
  })

  test("both sides' names survive a merge", () => {
    const archive = new Archive(memoryDatabase())
    archive.learnNames(LID, [{ source: "push", name: "ada_l", seenAt: 1 }])
    archive.learnNames(PN, [
      { source: "push", name: "Ada", seenAt: 2 },
      { source: "contact", name: "Ada Lovelace" },
    ])
    archive.learnPair(PN, LID)
    expect(archive.getPerson(LID)).toMatchObject({
      name: "Ada Lovelace",
      aliases: ["Ada", "ada_l"],
    })
  })
})

describe("names", () => {
  test("display prefers the address book, then the WhatsApp name, then the phone, then the mask", () => {
    const archive = new Archive(memoryDatabase())
    archive.learnNames(LID, [{ source: "redacted", name: "+55∙∙∙∙∙∙∙∙99" }])
    expect(archive.getPerson(LID).name).toBe("+55∙∙∙∙∙∙∙∙99")
    archive.learnPair(PN, LID)
    expect(archive.getPerson(LID)).toMatchObject({ name: "+5511999999999", aliases: [] })
    archive.learnNames(LID, [{ source: "username", name: "@ada" }])
    expect(archive.getPerson(LID).name).toBe("@ada")
    archive.learnNames(LID, [{ source: "push", name: "Ada" }])
    expect(archive.getPerson(LID).name).toBe("Ada")
    archive.learnNames(LID, [{ source: "contact", name: "Ada Lovelace" }])
    expect(archive.getPerson(LID)).toMatchObject({ name: "Ada Lovelace", aliases: ["Ada", "@ada"] })
  })

  test("a newer name of the same source wins, and the old one stays searchable", () => {
    const archive = new Archive(memoryDatabase())
    archive.saveMessages([message({ chatJid: LID, id: "A" })])
    archive.learnNames(LID, [{ source: "push", name: "Augusta", seenAt: 100 }])
    archive.learnNames(LID, [{ source: "push", name: "Ada 🌻", seenAt: 200 }])
    expect(archive.getPerson(LID).name).toBe("Ada 🌻")
    expect(archive.findPeople("augusta", 10)).toEqual([
      { jid: LID, name: "Ada 🌻", phone: null, aliases: ["Augusta"], matched: "Augusta" },
    ])
  })

  test("names by source keep the newest of each", () => {
    const archive = new Archive(memoryDatabase())
    archive.learnNames(LID, [
      { source: "contact", name: "Ada (work)", seenAt: 100 },
      { source: "push", name: "Augusta", seenAt: 100 },
      { source: "push", name: "Ada 🌻", seenAt: 200 },
    ])
    expect(archive.namesBySource(LID)).toEqual({ contact: "Ada (work)", push: "Ada 🌻" })
  })

  test("search ignores accents and case, and finds a chat by its phone", () => {
    const archive = new Archive(memoryDatabase())
    archive.learnPair(PN, LID)
    archive.learnNames(LID, [{ source: "contact", name: "Zoë Ångström" }])
    archive.saveMessages([message({ chatJid: LID, id: "A" })])
    expect(archive.findChats("zoe", 10)).toMatchObject([
      { jid: LID, name: "Zoë Ångström", matched: null },
    ])
    expect(archive.findChats("angstrom", 10).map((chat) => chat.jid)).toEqual([LID])
    expect(archive.findChats("99999", 10).map((chat) => chat.jid)).toEqual([LID])
    expect(archive.findChats("pedro", 10)).toEqual([])
  })

  test("groups are named by their subject", () => {
    const archive = new Archive(memoryDatabase())
    archive.saveChats([{ jid: "1@g.us" }])
    archive.learnNames("1@g.us", [{ source: "subject", name: "Book club" }])
    expect(archive.getChat("1@g.us")).toMatchObject({
      name: "Book club",
      type: "group",
      phone: null,
    })
  })
})

describe("messages", () => {
  test("search ignores accents and case and reports the sender by name", () => {
    const archive = new Archive(memoryDatabase())
    archive.learnNames(LID, [{ source: "push", name: "Ada" }])
    archive.saveMessages([
      message({ chatJid: LID, id: "A", text: "Vamos tomar AÇAÍ amanhã?" }),
      message({ chatJid: LID, id: "B", text: "outra coisa" }),
    ])
    const hits = archive.searchMessages({ query: "acai", limit: 10 })
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({
      id: "A",
      senderName: "Ada",
      chatName: "Ada",
      snippet: "Vamos tomar [AÇAÍ] amanhã?",
    })
  })

  test("a revoke keeps the text and media, also through a redelivery without them", () => {
    const archive = new Archive(memoryDatabase())
    const media = {
      mimetype: "image/jpeg",
      fileName: null,
      bytes: 1000,
      seconds: null,
      width: null,
      height: null,
    }
    archive.saveMessages([message({ chatJid: LID, id: "A", text: "te ligo amanhã", media })])
    archive.applyRevoke(LID, "A")
    archive.saveMessages([message({ chatJid: LID, id: "A", text: null, media: null })])
    expect(archive.getMessage(LID, "A")).toMatchObject({
      text: "te ligo amanhã",
      media,
      deleted: true,
    })
    expect(archive.searchMessages({ query: "amanhã", limit: 10 })).toHaveLength(1)
  })

  test("an edit replaces the searchable text and survives a redelivery of the original", () => {
    const archive = new Archive(memoryDatabase())
    archive.saveMessages([message({ chatJid: LID, id: "A", text: "reunião às 10" })])
    archive.applyEdit(LID, "A", "reunião às 11", [])
    archive.saveMessages([message({ chatJid: LID, id: "A", text: "reunião às 10" })])
    expect(archive.getMessage(LID, "A")).toMatchObject({ text: "reunião às 11", edited: true })
    expect(archive.searchMessages({ query: "11", limit: 10 })).toHaveLength(1)
    expect(archive.searchMessages({ query: "10", limit: 10 })).toHaveLength(0)
  })

  test("a transcript is searchable, survives a redelivery and stays after a revoke", () => {
    const archive = new Archive(memoryDatabase())
    const voice = message({ chatJid: LID, id: "V", kind: "voice", text: null })
    archive.saveMessages([voice])
    expect(archive.getMessage(LID, "V")?.transcript).toBeNull()

    archive.saveTranscript(LID, "V", "meet me at the café at eight")
    archive.saveMessages([voice])
    expect(archive.getMessage(LID, "V")?.transcript).toBe("meet me at the café at eight")
    expect(archive.searchMessages({ query: "cafe", limit: 10 })).toMatchObject([
      { id: "V", snippet: "meet me at the [café] at eight" },
    ])

    archive.applyRevoke(LID, "V")
    expect(archive.getMessage(LID, "V")).toMatchObject({
      transcript: "meet me at the café at eight",
      deleted: true,
    })
    expect(archive.searchMessages({ query: "cafe", limit: 10 })).toHaveLength(1)
  })

  test("a message the phone uploaded again replaces the archived one", () => {
    const archive = new Archive(memoryDatabase())
    const old = new Uint8Array([1, 2, 3])
    archive.saveMessages([message({ chatJid: LID, id: "I", kind: "image", raw: old })])

    archive.saveRaw(LID, "I", new Uint8Array([4, 5]))
    expect(archive.getRaw(LID, "I")).toEqual(new Uint8Array([4, 5]))
  })

  test("late conversions cannot add or overwrite text after a revoke", () => {
    const archive = new Archive(memoryDatabase())
    archive.saveMessages([
      message({ chatJid: LID, id: "V", kind: "voice", text: null }),
      message({ chatJid: LID, id: "P", kind: "image", text: null }),
    ])
    archive.saveDescription(LID, "P", "saved")
    expect(archive.hasActiveMessage(LID, "V")).toBe(true)
    expect(archive.hasActiveMessage(LID, "missing")).toBe(false)
    archive.applyRevoke(LID, "V")
    archive.applyRevoke(LID, "P")
    expect(archive.hasActiveMessage(LID, "V")).toBe(false)
    archive.saveDescription(LID, "P", "late")
    archive.saveTranscript(LID, "V", "late")
    expect(archive.getMessage(LID, "V")?.transcript).toBeNull()
    expect(archive.getMessage(LID, "P")?.description).toBe("saved")
    expect(archive.searchMessages({ query: "late", limit: 10 })).toEqual([])
  })

  test("an image description is searchable and stays after a revoke", () => {
    const archive = new Archive(memoryDatabase())
    archive.saveMessages([message({ chatJid: LID, id: "I", kind: "image", text: null })])

    archive.saveDescription(LID, "I", "Comprovante de Pix. Valor: R$ 350,00")
    expect(archive.getMessage(LID, "I")?.description).toBe("Comprovante de Pix. Valor: R$ 350,00")
    expect(archive.searchMessages({ query: "comprovante pix", limit: 10 })).toMatchObject([
      { id: "I" },
    ])

    archive.applyRevoke(LID, "I")
    expect(archive.getMessage(LID, "I")).toMatchObject({
      description: "Comprovante de Pix. Valor: R$ 350,00",
      deleted: true,
    })
    expect(archive.searchMessages({ query: "comprovante", limit: 10 })).toHaveLength(1)
  })

  test("mentions resolve to names", () => {
    const archive = new Archive(memoryDatabase())
    archive.learnPair(PN, LID)
    archive.learnNames(LID, [{ source: "push", name: "Ada" }])
    archive.saveMessages([
      message({ chatJid: "1@g.us", id: "A", text: "oi @5511999999999", mentions: [PN] }),
    ])
    expect(archive.getMessage("1@g.us", "A")?.mentions).toEqual([
      { user: "5511999999999", jid: LID, name: "Ada", phone: "+5511999999999" },
    ])
  })

  test("an edit replaces the mentions, and one that only drops them is news", () => {
    const archive = new Archive(memoryDatabase())
    archive.saveMessages([
      message({ chatJid: "1@g.us", id: "A", text: "oi @123456789", mentions: [LID] }),
    ])
    expect(archive.applyEdit("1@g.us", "A", "oi @123456789", [])).toBe(true)
    expect(archive.getMessage("1@g.us", "A")?.mentions).toEqual([])
    expect(archive.applyEdit("1@g.us", "A", "oi @123456789", [])).toBe(false)
    expect(archive.applyEdit("1@g.us", "A", "oi @123456789", [LID])).toBe(true)
    expect(archive.getMessage("1@g.us", "A")?.mentions.map((mention) => mention.jid)).toEqual([LID])
  })
})

describe("replies", () => {
  test("a reply knows whether the quoted message is this account's, and who wrote it", () => {
    const archive = new Archive(memoryDatabase())
    archive.learnPair(PN, LID)
    archive.saveMessages([
      message({ chatJid: "1@g.us", id: "MINE", fromMe: true, senderJid: null }),
      message({
        chatJid: "1@g.us",
        id: "R1",
        senderJid: LID,
        quotedId: "MINE",
        quotedSenderJid: "9@lid",
      }),
      message({
        chatJid: "1@g.us",
        id: "R2",
        senderJid: LID,
        quotedId: "GONE",
        quotedSenderJid: PN,
      }),
    ])
    expect(archive.getMessage("1@g.us", "R1")).toMatchObject({
      quotedId: "MINE",
      quotedFromMe: true,
    })
    // Not archived: only the author named in the reply is known, canonical.
    expect(archive.getMessage("1@g.us", "R2")).toMatchObject({
      quotedFromMe: null,
      quotedSenderJid: LID,
    })
  })
})
