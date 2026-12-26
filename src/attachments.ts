import type { AnyMessageContent } from "@oxidezap/baileyrs/lib/Types/Message.js"
import { z } from "zod"
import { toBase64 } from "./bytes"
import { sendKey } from "./send-schema"

export const MAX_FILE = 8 * 1024 * 1024

// One transfer per account. A client may open a handful of files together.
// Never enqueue a send or forward that could outlive the user's request.
export class AttachmentTransfers {
  private busy = false
  private readonly waiting = new Set<() => void>()

  constructor(private readonly waitMs = 15_000) {}

  async run<T>(operation: "read" | "send", work: () => Promise<T>): Promise<T> {
    if (this.busy) {
      if (operation === "send")
        throw new Error("Attachment in progress. Retry shortly with the same idempotency key.")
      if (this.waiting.size >= 3)
        throw new Error("Too many attachment downloads. Open this message separately in a moment.")
      await new Promise<void>((resolve, reject) => {
        const ready = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          this.waiting.delete(ready)
          reject(new Error("Download queue timed out. Open this message separately."))
        }, this.waitMs)
        this.waiting.add(ready)
      })
    } else {
      this.busy = true
    }
    try {
      return await work()
    } finally {
      const next = this.waiting.values().next().value
      if (next) {
        this.waiting.delete(next)
        next()
      } else {
        this.busy = false
      }
    }
  }
}

const mime = z.string().max(200)
const name = z.string().max(500)
export const key = sendKey.optional()
export const sendFile = z
  .object({
    to: z.string().min(1),
    file: z
      .object({
        download_url: z.url().max(16384),
        file_id: z.string().min(1).max(500),
        mime_type: mime.optional(),
        file_name: name.optional(),
      })
      .optional(),
    data_base64: z
      .string()
      .min(4)
      .max(Math.ceil(MAX_FILE / 3) * 4)
      .optional(),
    mime_type: mime.optional(),
    file_name: name.optional(),
    kind: z.enum(["auto", "document", "image", "video", "audio", "voice"]).default("auto"),
    caption: z.string().max(1024).optional(),
    reply_to: z.string().min(1).optional(),
    expected_latest_id: z
      .string()
      .min(1)
      .optional()
      .describe("Stop if the destination chat has changed since this message."),
    idempotency_key: key,
  })
  .refine((i) => Boolean(i.file) !== Boolean(i.data_base64), "Pass exactly one file or data_base64")

export function checkSize(size: number | null): void {
  if (!size || size < 0 || size > MAX_FILE) throw new Error("Attachment must be 1 byte to 8 MiB")
}

export function cleanName(value: string): string {
  return (
    value
      .replace(/[\\/"<>:|?*\p{Cc}\p{Cf}]/gu, "_")
      .trim()
      .slice(0, 180) || "attachment"
  )
}

function baseMime(value: string) {
  return value.split(";")[0]?.trim().toLowerCase() ?? ""
}

export function cleanMime(value: string): string {
  const type = baseMime(value)
  if (!type || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type))
    throw new Error("Provide a valid MIME type")
  return type
}

// WhatsApp often appends "; codecs=opus". Clients choose a decoder by the
// base type and some need an extension when a voice note has no filename.
const inlineFormats = new Map<string, readonly ["audio" | "image" | "pdf", string]>([
  ["audio/ogg", ["audio", "ogg"]],
  ["audio/mpeg", ["audio", "mp3"]],
  ["audio/wav", ["audio", "wav"]],
  ["audio/mp4", ["audio", "m4a"]],
  ["audio/aac", ["audio", "aac"]],
  ["image/jpeg", ["image", "jpg"]],
  ["image/png", ["image", "png"]],
  ["image/webp", ["image", "webp"]],
  ["image/gif", ["image", "gif"]],
  ["application/pdf", ["pdf", "pdf"]],
])

export function inlineType(value: string) {
  return inlineFormats.get(baseMime(value))?.[0] ?? null
}

export function isAudioAttachment(kind: string, mimeType: string) {
  return (
    kind === "voice" ||
    kind === "audio" ||
    (kind === "document" && baseMime(mimeType).startsWith("audio/"))
  )
}

export function attachmentName(fileName: string | null, kind: string, mimetype: string) {
  if (fileName?.trim()) return cleanName(fileName)
  const extension = inlineFormats.get(baseMime(mimetype))?.[1]
  return cleanName(extension ? kind + "." + extension : kind)
}

export function publicUrl(value: string): URL {
  const url = new URL(value)
  const host = url.hostname.replace(/\.$/, "")
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !host.includes(".") ||
    /:|^\d+(\.\d+){3}$|\.(localhost|local|internal|test|invalid)$/.test(host)
  ) {
    throw new Error("Use a public HTTPS file URL")
  }
  return url
}

export async function bounded(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.byteLength
    if (size > MAX_FILE) throw new Error("Attachment exceeds 8 MiB")
    parts.push(chunk)
  }
  checkSize(size)
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of parts) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

async function fetchFile(url: string) {
  const response = await fetch(publicUrl(url), {
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  })
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_FILE) {
    await response.body?.cancel()
    throw new Error("Request a fresh upload of at most 8 MiB")
  }
  return { data: await bounded(response.body), type: response.headers.get("content-type") }
}

export async function prepareAttachment(input: z.output<typeof sendFile>) {
  const file = input.file ? await fetchFile(input.file.download_url) : null
  const data = file?.data ?? Uint8Array.from(atob(input.data_base64 ?? ""), (c) => c.charCodeAt(0))
  checkSize(data.byteLength)
  return {
    data,
    to: input.to,
    kind: input.kind,
    caption: input.caption,
    replyTo: input.reply_to,
    expectedLatestId: input.expected_latest_id,
    idempotencyKey: input.idempotency_key,
    mimetype: cleanMime(input.mime_type ?? input.file?.mime_type ?? file?.type ?? ""),
    fileName: cleanName(input.file_name ?? input.file?.file_name ?? "attachment"),
  }
}

export type Attachment = Awaited<ReturnType<typeof prepareAttachment>>

export function attachmentKind(input: Attachment) {
  const { data, caption, mimetype } = input
  checkSize(data.byteLength)
  const auto = ["image/jpeg", "image/png"].includes(mimetype)
    ? "image"
    : mimetype === "video/mp4"
      ? "video"
      : ["audio/mpeg", "audio/mp4", "audio/ogg", "audio/aac"].includes(mimetype)
        ? "audio"
        : "document"
  const kind = input.kind === "auto" ? auto : input.kind
  if (kind === "voice") {
    const header = new TextDecoder().decode(data.subarray(0, 256))
    if (mimetype !== "audio/ogg" || !header.startsWith("OggS") || !header.includes("OpusHead"))
      throw new Error("Voice requires an Ogg/Opus file")
  } else if (kind !== "document" && kind !== auto)
    throw new Error("MIME type does not match kind. Use document to send the original file.")
  if ((kind === "audio" || kind === "voice") && caption)
    throw new Error("Audio does not support captions")
  return kind
}

export function attachmentContent(input: Attachment): AnyMessageContent {
  const { data, caption, mimetype, fileName } = input
  const kind = attachmentKind(input)
  const media = { url: "data:;base64," + toBase64(data) }
  if (kind === "image") return { image: media, mimetype, caption }
  if (kind === "video") return { video: media, mimetype, caption }
  if (kind === "document") return { document: media, mimetype, caption, fileName }
  return { audio: media, mimetype, ptt: kind === "voice" }
}
