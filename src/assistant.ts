import {
  REVIEW_DAYS,
  REVIEW_LIMIT,
  type Archive,
  type ArchivedMessage,
  type ChatListQuery,
  type ChatSummary,
} from "./store/archive"
import { formatLocal } from "./time"

export const SERVER_VERSION = "2.7.1"

export interface ToolActivity {
  at: number
  tool: string
  ok: boolean
  ms: number
  reference: string
  audio_status?: "ready" | "original" | "no_speech" | "unavailable" | "pending"
}

export interface InboxInput {
  type: ChatListQuery["type"]
  unread_only: boolean
  offset: number
  limit: number
  messages_per_chat: number
}

export interface FollowUpInput {
  days: number
  min_age_minutes: number
  already_read_only: boolean
  offset: number
  limit: number
  messages_per_chat: number
}

export interface ReviewInput {
  chat?: string | undefined
  unread_only: boolean
  offset: number
  limit: number
}

export function reviewedMessages(
  archive: Pick<Archive, "reviews">,
  input: ReviewInput,
  timeZone: string,
  now: number,
) {
  const rows = archive.reviews(
    {
      chatJid: input.chat,
      unreadOnly: input.unread_only,
      offset: input.offset,
      limit: input.limit + 1,
    },
    now,
  )
  return {
    days: REVIEW_DAYS,
    max_messages: REVIEW_LIMIT,
    read_receipts: false,
    next_offset: rows.length > input.limit ? input.offset + input.limit : null,
    messages: rows.slice(0, input.limit).map(({ message, reviewedAt, via, unread }) => ({
      chat_jid: message.chatJid,
      chat: message.chatName ?? message.chatJid,
      chat_unread: unread,
      shown_at: new Date(reviewedAt).toISOString(),
      via,
      ...preview(message, timeZone),
    })),
  }
}

// Keep the summary small even for long documents and group chats. A preview
// must never trigger new media processing or include deleted text.
export function preview(message: ArchivedMessage, zone: string) {
  const source = message.text ? "text" : message.transcript ? "transcript" : "description"
  const text = message.deleted ? null : message[source]?.trim().replace(/\s+/g, " ")
  return {
    message_id: message.id,
    at: formatLocal(message.sentAt, zone),
    direction: message.fromMe ? "outgoing" : "incoming",
    from: message.fromMe ? "me" : (message.senderName ?? message.senderJid ?? message.chatJid),
    kind: message.kind,
    ...(message.deleted ? { deleted: true } : {}),
    ...(text ? { source, preview: text.length > 220 ? text.slice(0, 219) + "…" : text } : {}),
    ...(message.quotedId ? { reply_to: message.quotedId } : {}),
    ...(message.quotedFromMe ? { replies_to_me: true } : {}),
    ...(message.media && !message.deleted ? { has_media: true } : {}),
  }
}

export function inboxBrief(
  archive: Pick<Archive, "getMessages" | "listChats"> & Partial<Pick<Archive, "lastReviewed">>,
  input: InboxInput,
  timeZone: string,
) {
  const page = archive.listChats({
    type: input.type,
    unreadOnly: input.unread_only,
    includeArchived: false,
    limit: input.limit + 1,
    offset: input.offset,
  })
  return summarizePage(archive, page, input, timeZone)
}

export function followUpBrief(
  archive: Pick<Archive, "getMessages" | "followUps" | "lastReviewed">,
  input: FollowUpInput,
  timeZone: string,
  self: string | null,
  now: number,
) {
  const seconds = Math.floor(now / 1000)
  const page = archive.followUps({
    since: seconds - 86400 * input.days,
    until: seconds - 60 * input.min_age_minutes,
    alreadyReadOnly: input.already_read_only,
    limit: input.limit + 1,
    offset: input.offset,
    self,
  })
  return {
    ...summarizePage(archive, page, input, timeZone, seconds),
    review:
      "Last message was incoming. A conversation may already be resolved or handled by phone. Review the context before drafting. Send nothing without explicit approval.",
    days: input.days,
    min_age_minutes: input.min_age_minutes,
    already_read_only: input.already_read_only,
  }
}

function summarizePage(
  archive: Pick<Archive, "getMessages"> & Partial<Pick<Archive, "lastReviewed">>,
  page: ChatSummary[],
  input: Pick<InboxInput, "limit" | "offset" | "messages_per_chat">,
  timeZone: string,
  nowSeconds?: number,
) {
  const chats = page.slice(0, input.limit).map((chat) => {
    const messages = archive.getMessages({ chatJid: chat.jid, limit: input.messages_per_chat })
    const latest = messages.at(-1)
    const previous = latest ? archive.lastReviewed?.(chat.jid, latest.id, Date.now()) : null
    return {
      chat_jid: chat.jid,
      name: chat.name ?? chat.jid,
      type: chat.type,
      unread: chat.unreadCount,
      latest_previously_shown_at: previous ? new Date(previous).toISOString() : null,
      last_direction: latest ? (latest.fromMe ? "outgoing" : "incoming") : "unknown",
      ...(latest && nowSeconds !== undefined
        ? { minutes_since_last_message: Math.floor((nowSeconds - latest.sentAt) / 60) }
        : {}),
      messages: messages.map((message) => preview(message, timeZone)),
    }
  })
  return {
    time_zone: timeZone,
    read_receipts: false,
    chats,
    next_offset: page.length > input.limit ? input.offset + input.limit : null,
  }
}
