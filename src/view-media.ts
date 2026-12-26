import { cleanMime, inlineType, isAudioAttachment } from "./attachments"
import { type MediaFile, toBase64 } from "./bytes"
import type { AiBudget } from "./usage"
import { withDeadline } from "./deadline"
import { errorText } from "./errors"
import type { ArchivedMessage } from "./store/archive"
import { readAudio, type ReadMessage, type VoiceTranscripts } from "./transcribe"

// Text that stands in for an image. `pending` is still running, `unavailable` failed
// with `descriptionError`.
export type DescriptionStatus = "pending" | "unavailable"
export type MediaMode = "auto" | "text"

export interface ShownImage extends MediaFile {
  // The file the message carries, or the small preview inside the message.
  readonly source: "original" | "thumbnail"
}

export interface MediaView {
  readonly message: ReadMessage
  readonly image: ShownImage | null
  // An original PDF. Images retain the source marker above.
  readonly original?: MediaFile
  // The text of a document that isn't an image, such as a PDF or a spreadsheet, as Markdown.
  readonly text?: string
  // Why a preview, text or the original could not be provided in full.
  readonly notice?: string
  readonly descriptionStatus?: DescriptionStatus
  readonly descriptionError?: string
}

// What an image shows and the text in it. "" when there is nothing to say.
export type Vision = (image: MediaFile) => Promise<string>

// A document's text as Markdown: a PDF, a Word file, a spreadsheet.
export type DocumentReader = (file: MediaFile & { readonly name: string }) => Promise<string>

export interface MediaViewerDeps {
  // Null when descriptions are off, or a message that says how to fix the configuration.
  readonly vision: Vision | null | string
  // Null where documents are not read.
  readonly documents?: DocumentReader | null
  readonly transcripts: VoiceTranscripts
  fetchMedia(message: ArchivedMessage): Promise<MediaFile>
  // The JPEG preview inside the message, null when it has none.
  thumbnail(message: ArchivedMessage): Uint8Array | null
  saveDescription(message: ArchivedMessage, description: string): void
  // Keeps a description the view stopped waiting for alive until it saves.
  waitUntil(work: Promise<unknown>): void
  readonly waitMs?: number
}

export interface MediaViewer {
  view(message: ArchivedMessage, mode?: MediaMode): Promise<MediaView>
}

const WAIT_MS = 15_000
// Keep the base64 block within 5 MB. Explicit downloads have a separate limit.
const MAX_SHOWN_BYTES = 3_750_000
// Durable Object RPC carries at most 32 MiB.
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024
// Characters of a document's text shown, and kept as its description for search.
const MAX_DOCUMENT_CHARS = 30_000
const MAX_KEPT_CHARS = 8_000

type Described = Pick<MediaView, "message" | "descriptionStatus" | "descriptionError">

function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`
}

function isImageDocument(message: ArchivedMessage): boolean {
  return message.media?.mimetype?.trim().toLowerCase().startsWith("image/") === true
}

export function mediaViewer(deps: MediaViewerDeps): MediaViewer {
  const { vision, waitMs = WAIT_MS } = deps
  const describing = new Map<string, Promise<string>>()

  function preview(message: ArchivedMessage): ShownImage | null {
    const bytes = deps.thumbnail(message)
    return bytes ? { bytes, mimetype: "image/jpeg", source: "thumbnail" } : null
  }

  async function describe(
    message: ArchivedMessage,
    file: MediaFile,
    toText: Vision | string,
  ): Promise<Described> {
    function unavailable(error: unknown): Described {
      return { message, descriptionStatus: "unavailable", descriptionError: errorText(error) }
    }
    if (typeof toText === "string") return unavailable(toText)
    const key = JSON.stringify([message.chatJid, message.id])
    let job = describing.get(key)
    if (!job) {
      job = toText(file)
        .then((text) => {
          const description = tidyDescription(text)
          deps.saveDescription(message, description)
          return description
        })
        .finally(() => describing.delete(key))
      describing.set(key, job)
      deps.waitUntil(job.catch(() => undefined))
    }
    const described = job.then(
      (description): Described => ({ message: { ...message, description } }),
      unavailable,
    )
    return withDeadline(described, waitMs, { message, descriptionStatus: "pending" })
  }

  async function download(message: ArchivedMessage): Promise<MediaFile> {
    const size = message.media?.bytes ?? 0
    if (size > MAX_DOWNLOAD_BYTES) throw new Error(`the file is too large (${megabytes(size)})`)
    const file = await deps.fetchMedia(message)
    if (!file.bytes.length) throw new Error("the file is empty")
    if (file.bytes.length > MAX_DOWNLOAD_BYTES) throw new Error("the file exceeds 20 MiB")
    return { bytes: file.bytes, mimetype: cleanMime(file.mimetype) }
  }

  async function viewImage(message: ArchivedMessage, mode: MediaMode): Promise<MediaView> {
    const textOnly = mode === "text"
    const describable = message.kind !== "sticker"
    if (textOnly && message.description !== null) return { message, image: null }
    if (textOnly && (!describable || vision === null)) {
      return {
        message,
        image: null,
        descriptionStatus: "unavailable",
        descriptionError: describable
          ? "Image descriptions are disabled."
          : "Stickers have no text preview.",
      }
    }
    let file: MediaFile
    try {
      file = await download(message)
    } catch (error) {
      return {
        message,
        image: textOnly ? null : preview(message),
        notice: `the original image is unavailable: ${errorText(error)}`,
      }
    }
    if (
      !textOnly &&
      file.bytes.length <= MAX_SHOWN_BYTES &&
      inlineType(file.mimetype) === "image"
    ) {
      return { message, image: { ...file, source: "original" } }
    }
    const described =
      describable && message.description === null && vision !== null
        ? await describe(message, file, vision)
        : { message }
    if (textOnly) return { ...described, image: null }
    return {
      ...described,
      image: preview(message),
      notice:
        file.bytes.length > MAX_SHOWN_BYTES
          ? `the image is too large to show (${megabytes(file.bytes.length)})`
          : "the image format cannot be shown inline",
    }
  }

  async function viewDocument(message: ArchivedMessage, mode: MediaMode): Promise<MediaView> {
    const canShow =
      mode === "auto" &&
      inlineType(message.media?.mimetype ?? "") === "pdf" &&
      (message.media?.bytes ?? 0) <= MAX_SHOWN_BYTES
    // A stored prefix at the limit may be truncated. Only reuse complete text.
    if (!canShow && message.description && message.description.length < MAX_KEPT_CHARS)
      return { message, image: null, text: message.description }
    const read = deps.documents
    if (!read && !canShow) throw new Error("documents are not read on this server")
    const file = await download(message)
    const pdf = inlineType(file.mimetype) === "pdf"
    if (mode === "auto" && pdf && file.bytes.length <= MAX_SHOWN_BYTES)
      return { message, image: null, original: file }
    if (!read) throw new Error("documents are not read on this server")
    const name = message.media?.fileName || (pdf ? "document.pdf" : "document")
    const text = (await read({ ...file, name })).trim()
    if (!text) return { message, image: null, notice: "No document text was extracted." }
    if (message.description === null) {
      deps.saveDescription(message, text.slice(0, MAX_KEPT_CHARS))
    }
    if (text.length <= MAX_DOCUMENT_CHARS) return { message, image: null, text }
    return {
      message,
      image: null,
      text: text.slice(0, MAX_DOCUMENT_CHARS),
      notice: `the document's text was cut at ${MAX_DOCUMENT_CHARS} of its ${text.length} characters`,
    }
  }

  return {
    async view(message, mode = "auto") {
      if (message.deleted) throw new Error("Media not found or deleted")
      // A host can reject an entire mixed audio response. Keep this tool usable
      // with text alone. get_attachment still serves the original audio.
      if (isAudioAttachment(message.kind, message.media?.mimetype ?? ""))
        return { message: await readAudio(deps.transcripts, message), image: null }
      switch (message.kind) {
        case "video":
        case "video_note": {
          if (mode === "text")
            return { message, image: null, notice: "Videos have no text preview." }
          const image = preview(message)
          if (image) return { message, image }
          return { message, image: null, notice: "the video has no preview" }
        }
        case "image":
        case "sticker":
          return viewImage(message, mode)
        case "document":
          if (isImageDocument(message)) return viewImage(message, mode)
          return viewDocument(message, mode)
        default:
          throw new Error(`a ${message.kind} message has no media to view`)
      }
    },
  }
}

// Vision models sometimes repeat a line until they run out of tokens.
export function tidyDescription(text: string): string {
  const lines: string[] = []
  for (const line of text.trim().split("\n")) {
    if (line.trim() === "" || line !== lines.at(-1)) lines.push(line)
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n")
}

const MISTRAL = "@cf/mistralai/mistral-small-3.1-24b-instruct"
const SCOUT = "@cf/meta/llama-4-scout-17b-16e-instruct"
// Enough for a dense receipt or screenshot; a model stuck repeating stops here.
const MAX_TOKENS = 700

interface VisionInput {
  readonly messages: { role: string; content: string | object[] }[]
  readonly max_tokens: number
}

const VISION_MODELS = {
  [MISTRAL]: (ai, input) => ai.run(MISTRAL, input),
  [SCOUT]: (ai, input) => ai.run(SCOUT, input),
} satisfies Record<string, (ai: Ai, input: VisionInput) => Promise<unknown>>

export type VisionModel = keyof typeof VISION_MODELS

function isVisionModel(model: string): model is VisionModel {
  return Object.hasOwn(VISION_MODELS, model)
}

function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code
  } catch {
    return code
  }
}

export function describePrompt(language: string | null): string {
  // Told to follow the language of the text in the image, the models still wrote English.
  const write = `Write in ${language ? languageName(language) : "English"}.`
  return [
    "You describe images sent on WhatsApp so they can be found by search later.",
    write,
    "Start with one or two sentences saying what the image is and what it shows.",
    "Then copy every readable piece of text exactly as written. No preamble, no markdown.",
  ].join(" ")
}

/** A document's text through Workers AI's toMarkdown, which reads PDF, Office files, HTML and CSV. */
export function documentsFromEnv(env: { readonly AI: Ai }): DocumentReader {
  return async (file) => {
    const converted = await env.AI.toMarkdown({
      name: file.name,
      blob: new Blob([file.bytes], { type: file.mimetype }),
    })
    if (converted.format === "error")
      throw new Error(`could not read the document: ${converted.error}`)
    return converted.data
  }
}

interface DescribeEnv {
  readonly DESCRIBE_MODEL?: string
  readonly DESCRIBE_LANGUAGE?: string
}

/** Workers AI image descriptions as configured, null when off, or a message that says what to fix. */
export function visionFromEnv(
  env: DescribeEnv & { readonly AI: Ai },
  budget: AiBudget,
): Vision | null | string {
  const model = env.DESCRIBE_MODEL?.trim() ?? ""
  if (model === "" || model === "off") return null
  if (!isVisionModel(model)) {
    return `DESCRIBE_MODEL must be one of ${Object.keys(VISION_MODELS).join(", ")} or "off", not "${model}".`
  }
  const system = describePrompt(env.DESCRIBE_LANGUAGE?.trim() || null)
  return async (image) => {
    const measured = budget.image(model)
    const result = await VISION_MODELS[model](env.AI, {
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: [
            { type: "text", text: "Describe this image." },
            {
              type: "image_url",
              image_url: { url: `data:${image.mimetype};base64,${toBase64(image.bytes)}` },
            },
          ],
        },
      ],
      max_tokens: MAX_TOKENS,
    })
    measured(result.usage)
    return result.response ?? ""
  }
}
