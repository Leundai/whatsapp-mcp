// One guard per account. All reads and reservations after hashing run without
// yielding. Only a validated request may call reserve(), immediately before I/O.
import { generateMessageIDV2Portable } from "@oxidezap/baileyrs/lib/Compatibility/message-ids.js"
import { withDeadline } from "../deadline"
import { RequestError } from "../errors"
import { recordCounts } from "./operations"
import type { SqlDatabase } from "./sql"

const DAY = 86_400_000
const RECENT = 120_000

export interface SendResult {
  chatJid: string
  id: string
  status: "sent" | "observed"
  send_reference: string
  deduplicated: boolean
  duplicate_reason?: "same_key" | "same_content" | "same_draft" | "in_flight"
}

export type SendLookup = { idempotency_key: string } | { send_reference: string }

interface Request {
  chat: string
  prefix: "" | "media:" | "forward-media:"
  parts: readonly string[]
  key?: string
  expected?: string
  // The wire representation can omit options the old fingerprint included.
  legacyParts?: readonly string[]
  alternateParts?: readonly string[]
}

type Attempt = {
  ref: string
  request_hash: string
  draft_hash: string | null
  message_id: string
  pending_chat: string | null
  recorded_at: number
  retries: number
}

type Submit = (reserve: () => string) => Promise<string | null | undefined>
interface Active {
  ref: string
  hash: string
  draft: string | null
  keys: Set<string>
  retries: number
  reserved: boolean
  work: Promise<SendResult>
}

async function digest(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

function conflict(legacy = false): never {
  throw new RequestError(
    409,
    "idempotency_conflict",
    legacy
      ? "This key was used before request verification was available. Nothing sent. Check the original chat."
      : "This key belongs to a different recipient or message. Nothing sent. Verify the original request before retrying.",
  )
}

function uncertain(ref: string): never {
  throw new RequestError(
    409,
    "send_unknown",
    "WhatsApp may already have sent this. Do not resend or change keys. Use get_send_status with send_reference " +
      ref +
      " and check the original chat.",
    ref,
  )
}

export class SendGuard {
  private readonly active = new Map<string, Active>()

  constructor(
    private readonly storage: SqlDatabase,
    private readonly ownJid: () => string | undefined,
    private readonly waitMs = 60_000,
  ) {}

  private get sql() {
    return this.storage.sql
  }

  private byKey(key: string) {
    return this.sql
      .exec<Attempt>(
        `SELECT a.* FROM send_keys k JOIN send_attempts a ON a.ref=k.ref
       WHERE k.key_hash=? AND a.recorded_at>=?`,
        key,
        Date.now() - DAY,
      )
      .next().value
  }

  private byContent(hash: string, alternate: string, draft: string | null) {
    // A lost response needs the full hold, even if a client drops its key.
    return this.sql
      .exec<Attempt>(
        `SELECT * FROM send_attempts WHERE request_hash IN (?,?) AND recorded_at>=?
       AND (pending_chat IS NOT NULL OR recorded_at>=? OR draft_hash=?)
       ORDER BY CASE WHEN draft_hash=? THEN 0 ELSE 1 END, recorded_at DESC LIMIT 1`,
        hash,
        alternate,
        Date.now() - DAY,
        Date.now() - RECENT,
        draft,
        draft,
      )
      .next().value
  }

  private state(row: Attempt) {
    if (row.pending_chat === null) return "sent"
    if (this.active.has(row.ref)) return "sending"
    // An outbound echo may arrive after a lost reply or worker restart. Only
    // trust our own preallocated message ID in the same chat, never text alone.
    const echo = this.sql
      .exec(
        `SELECT 1 FROM messages WHERE id=? AND from_me=1
       AND chat_jid IN (?, (SELECT lid FROM phone_lids WHERE pn=?)) LIMIT 1`,
        row.message_id,
        row.pending_chat,
        row.pending_chat,
      )
      .next()
    return echo.done ? "unknown" : "observed"
  }

  async status(lookup: SendLookup) {
    const key = "idempotency_key" in lookup ? await digest(lookup.idempotency_key) : undefined
    const row =
      "send_reference" in lookup
        ? this.sql
            .exec<Attempt>(
              "SELECT * FROM send_attempts WHERE ref=? AND recorded_at>=?",
              lookup.send_reference,
              Date.now() - DAY,
            )
            .next().value
        : this.byKey(key!)
    if (!row) {
      for (const task of this.active.values()) {
        if (
          (key && task.keys.has(key)) ||
          ("send_reference" in lookup && lookup.send_reference === task.ref)
        )
          return {
            status: "preparing",
            send_reference: task.ref,
            next_step: "Wait for the original request. Do not resend.",
          }
      }
      return {
        status: "not_found",
        next_step:
          "No recent record. This does not prove the message failed. Check the chat before taking any action.",
      }
    }
    const status = this.state(row)
    const known = status === "sent" || status === "observed"
    return {
      status,
      send_reference: row.ref,
      ...(known ? { id: row.message_id } : {}),
      recorded_at: new Date(row.recorded_at).toISOString(),
      key_expires_at: new Date(row.recorded_at + DAY).toISOString(),
      ...(row.draft_hash
        ? { draft_protected_until: new Date(row.recorded_at + DAY).toISOString() }
        : {}),
      content_protected_until: new Date(
        row.recorded_at + (row.pending_chat ? DAY : RECENT),
      ).toISOString(),
      retries_stopped: row.retries,
      next_step: known
        ? "Do not resend. The connector recorded an outgoing message. Delivery and reading are unverified."
        : status === "sending"
          ? "Wait for the original send. Do not resend."
          : "Do not resend. Check the original chat with the user. The outcome is uncertain.",
    }
  }

  unconfirmed() {
    return this.sql
      .exec<Attempt>(
        "SELECT * FROM send_attempts WHERE pending_chat IS NOT NULL AND recorded_at>=? ORDER BY recorded_at DESC,ref DESC",
        Date.now() - DAY,
      )
      .toArray()
      .filter((row) => this.state(row) === "unknown")
      .map((row) => ({ chat: row.pending_chat!, at: row.recorded_at, send_reference: row.ref }))
  }

  summary() {
    const counts = this.sql
      .exec<{ attempts: number; retries: number }>(
        "SELECT COUNT(*) attempts, COALESCE(SUM(retries),0) retries FROM send_attempts WHERE recorded_at>=?",
        Date.now() - DAY,
      )
      .one()
    return {
      attempts_24h: counts.attempts,
      retries_stopped_24h: counts.retries,
      unknown_24h: this.unconfirmed().length,
      in_progress: this.active.size,
    }
  }

  prune(now: number) {
    this.storage.transactionSync(() => {
      // Some SQLite hosts do not enable foreign-key cascades.
      this.sql.exec(
        "DELETE FROM send_keys WHERE ref IN (SELECT ref FROM send_attempts WHERE recorded_at<?)",
        now - DAY,
      )
      this.sql.exec("DELETE FROM send_attempts WHERE recorded_at<?", now - DAY)
    })
  }

  private bind(key: string, ref: string) {
    this.sql.exec("INSERT OR REPLACE INTO send_keys (key_hash,ref) VALUES (?,?)", key, ref)
  }

  private recordRetry(ref: string, key?: string) {
    this.storage.transactionSync(() => {
      if (key) this.bind(key, ref)
      this.sql.exec("UPDATE send_attempts SET retries=retries+1 WHERE ref=?", ref)
      recordCounts(this.storage, { duplicates_stopped: 1 })
    })
  }

  // Honour the pre-upgrade key and hash for their original lifetime. Never
  // write new raw idempotency keys or message bodies to the receipt tables.
  private legacy(request: Request, oldHash: string, oldKey: string) {
    const now = Math.floor(Date.now() / 1000)
    const prior = this.sql
      .exec<{ message_id: string; request_hash: string | null; sent_at: number }>(
        "SELECT message_id,request_hash,sent_at FROM sent WHERE request_key=? AND sent_at>=?",
        request.prefix + (request.key ?? oldKey),
        now - (request.key ? DAY : RECENT) / 1000,
      )
      .next().value
    if (prior && prior.request_hash !== oldHash) conflict(prior.request_hash === null)
    const row =
      prior ??
      this.sql
        .exec<{ message_id: string; sent_at: number }>(
          "SELECT message_id,sent_at FROM sent WHERE request_hash=? AND sent_at>=? ORDER BY sent_at DESC LIMIT 1",
          oldHash,
          now - RECENT / 1000,
        )
        .next().value
    if (!row) return undefined
    return { ...row, sameKey: Boolean(prior && request.key) }
  }

  async run(request: Request, submit: Submit): Promise<SendResult> {
    const { chat, parts, prefix } = request
    const legacy = request.legacyParts ?? parts
    const fingerprint = (fields: readonly string[]) => digest(JSON.stringify([prefix, ...fields]))
    const [hash, alias, oldHash, oldKey, key, draft] = await Promise.all([
      fingerprint(parts),
      request.alternateParts && fingerprint(request.alternateParts),
      request.legacyParts && fingerprint(legacy),
      digest(legacy.join("\u0000")),
      request.key && digest(request.key),
      request.expected ? digest(request.expected) : null,
    ])
    const alternate = alias ?? hash
    const matches = (prior: string) => prior === hash || prior === alternate
    const bound = key ? this.byKey(key) : undefined
    if (bound && !matches(bound.request_hash)) conflict()
    const prior = bound ? undefined : this.legacy(request, oldHash ?? hash, oldKey)
    // Prefer an older exact key or reviewed draft over a newer, intentional
    // repeat with the same text. A changed key must keep the first receipt.
    const row =
      bound ??
      (prior?.sameKey
        ? this.sql
            .exec<Attempt>(
              "SELECT * FROM send_attempts WHERE message_id=? AND request_hash IN (?,?) LIMIT 1",
              prior.message_id,
              hash,
              alternate,
            )
            .next().value
        : this.byContent(hash, alternate, draft))
    const active = [...this.active.values()]
    const sameKey = key ? active.find((task) => task.keys.has(key)) : undefined
    if (sameKey && !matches(sameKey.hash)) conflict()
    const pending = row
      ? this.active.get(row.ref)
      : (sameKey ?? (!prior?.sameKey && active.find((task) => matches(task.hash))))
    if (pending) {
      if (pending.reserved) this.recordRetry(pending.ref, key)
      else pending.retries++
      if (key) pending.keys.add(key)
      return { ...(await pending.work), deduplicated: true, duplicate_reason: "in_flight" }
    }

    if (row) {
      this.recordRetry(row.ref, key)
      const status = this.state(row)
      if (status !== "sent" && status !== "observed") uncertain(row.ref)
      return {
        chatJid: chat,
        id: row.message_id,
        status,
        send_reference: row.ref,
        deduplicated: true,
        duplicate_reason:
          bound || prior?.sameKey
            ? "same_key"
            : draft && row.draft_hash === draft
              ? "same_draft"
              : "same_content",
      }
    }
    const ref = crypto.randomUUID()
    if (prior) {
      this.storage.transactionSync(() => {
        this.sql.exec(
          "INSERT INTO send_attempts (ref,request_hash,message_id,recorded_at,retries) VALUES (?,?,?,?,1)",
          ref,
          hash,
          prior.message_id,
          prior.sent_at * 1000,
        )
        if (key) this.bind(key, ref)
        recordCounts(this.storage, { duplicates_stopped: 1 })
      })
      return {
        chatJid: chat,
        id: prior.message_id,
        status: "sent",
        send_reference: ref,
        deduplicated: true,
        duplicate_reason: prior.sameKey ? "same_key" : "same_content",
      }
    }

    const task: Active = {
      ref,
      hash,
      draft,
      keys: new Set(key ? [key] : []),
      retries: 0,
      reserved: false,
      work: Promise.resolve().then(async () => {
        // Stop waiting for an unresponsive bridge. A late reply can still
        // finish this receipt, but no new handoff can start after the timeout.
        const receipt = await withDeadline(this.dispatch(chat, task, submit), this.waitMs, null)
        if (receipt) return receipt
        if (task.reserved) return uncertain(task.ref)
        throw new RequestError(
          503,
          "not_connected",
          "Timed out preparing the send. Nothing sent. Check the connection.",
        )
      }),
    }
    this.active.set(ref, task)
    try {
      return await task.work
    } finally {
      this.active.delete(ref)
    }
  }

  private async dispatch(chat: string, task: Active, submit: Submit): Promise<SendResult> {
    const reserve = () => {
      if (task.reserved || !this.active.has(task.ref)) throw new Error("Invalid send reservation")
      const id = generateMessageIDV2Portable(this.ownJid())
      this.storage.transactionSync(() => {
        this.sql.exec(
          `INSERT INTO send_attempts (ref,request_hash,draft_hash,message_id,pending_chat,recorded_at,retries)
           VALUES (?,?,?,?,?,?,?)`,
          task.ref,
          task.hash,
          task.draft,
          id,
          chat,
          Date.now(),
          task.retries,
        )
        for (const key of task.keys) this.bind(key, task.ref)
        recordCounts(this.storage, { send_attempts: 1, duplicates_stopped: task.retries })
      })
      task.reserved = true
      return id
    }
    try {
      const id = await submit(reserve)
      if (!id || !task.reserved) throw new Error("Missing WhatsApp send receipt")
      this.sql.exec(
        "UPDATE send_attempts SET pending_chat=NULL,message_id=?,recorded_at=? WHERE ref=?",
        id,
        Date.now(),
        task.ref,
      )
      return { chatJid: chat, id, status: "sent", send_reference: task.ref, deduplicated: false }
    } catch (error) {
      // Validation failures reserve nothing. A failure after handoff may have
      // happened after the phone accepted the message. Never retry it here.
      if (!task.reserved) throw error
      return uncertain(task.ref)
    }
  }

  forgetActive() {
    this.active.clear()
  }
}
