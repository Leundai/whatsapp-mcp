import { describe, expect, test } from "bun:test"

import type { MediaFile } from "../src/bytes"
import type { ArchivedMessage } from "../src/store/archive"
import { type VoiceTranscripts, voiceTranscripts } from "../src/transcribe"
import {
  describePrompt,
  type MediaViewerDeps,
  mediaViewer,
  tidyDescription,
  type Vision,
} from "../src/view-media"
import { archivedMessage } from "./archived-message"

const PREVIEW = new Uint8Array([0xff, 0xd8, 0xff, 0x01])

function image(id: string, overrides: Partial<ArchivedMessage> = {}): ArchivedMessage {
  const media = { mimetype: "image/jpeg", fileName: null, bytes: 1000 }
  return archivedMessage(id, {
    kind: "image",
    media: { ...media, seconds: null, width: null, height: null },
    ...overrides,
  })
}

function pdf(id: string): ArchivedMessage {
  return image(id, {
    kind: "document",
    media: {
      mimetype: "application/pdf",
      fileName: "a.pdf",
      bytes: 10,
      seconds: null,
      width: null,
      height: null,
    },
  })
}

function voice(id: string, bytes = 10, mimetype = "audio/ogg; codecs=opus"): ArchivedMessage {
  return archivedMessage(id, {
    media: { mimetype, fileName: null, bytes, seconds: 2, width: null, height: null },
  })
}

// Every image file holds its message id. Records what was downloaded, described,
// saved and left running in the background.
function fakeAccount(
  vision: Vision | null | string = async (file) =>
    `a photo of ${new TextDecoder().decode(file.bytes)}`,
  options: { fileBytes?: number; failDownload?: string } = {},
) {
  const downloaded: string[] = []
  const saved = new Map<string, string>()
  const background: Promise<unknown>[] = []
  const transcripts: VoiceTranscripts = {
    read: async (messages) => messages.map((message) => ({ ...message, transcript: "hello" })),
  }
  const deps: MediaViewerDeps = {
    vision,
    transcripts,
    async fetchMedia(message): Promise<MediaFile> {
      downloaded.push(message.id)
      if (options.failDownload) throw new Error(options.failDownload)
      const bytes = options.fileBytes
        ? new Uint8Array(options.fileBytes)
        : new TextEncoder().encode(message.id)
      return { bytes, mimetype: message.media?.mimetype ?? "image/jpeg" }
    },
    thumbnail: () => PREVIEW,
    saveDescription: (message, description) => saved.set(message.id, description),
    waitUntil: (work) => background.push(work),
    waitMs: 50,
  }
  return { deps, downloaded, saved, background }
}

describe("view media", () => {
  test("an image shows as sent and only text mode saves a description", async () => {
    const account = fakeAccount()
    const viewer = mediaViewer(account.deps)
    const view = await viewer.view(image("CAT"))

    expect(view.image).toEqual({
      bytes: new TextEncoder().encode("CAT"),
      mimetype: "image/jpeg",
      source: "original",
    })
    expect(view.message.description).toBeNull()
    expect(account.saved.size).toBe(0)
    const fallback = await viewer.view(image("CAT"), "text")
    expect(fallback.message.description).toBe("a photo of CAT")
    expect(fallback.image).toBeNull()
    expect(account.saved.get("CAT")).toBe("a photo of CAT")
    expect((await viewer.view(fallback.message, "text")).message.description).toBe("a photo of CAT")
    expect(account.downloaded).toHaveLength(2)
  })

  test("simultaneous image views share the same pending description", async () => {
    const finish = Promise.withResolvers<string>()
    let calls = 0
    const account = fakeAccount(async () => {
      calls++
      return finish.promise
    })
    const viewer = mediaViewer(account.deps)
    const jobs = Array.from({ length: 10 }, () => viewer.view(image("CAT"), "text"))
    await Bun.sleep(1)
    finish.resolve("one photo")
    expect(
      (await Promise.all(jobs)).every((result) => result.message.description === "one photo"),
    ).toBe(true)
    expect(calls).toBe(1)
  })

  test("an image already described is not described again", async () => {
    let calls = 0
    const account = fakeAccount(async () => {
      calls += 1
      return "again"
    })
    const view = await mediaViewer(account.deps).view(image("CAT", { description: "a cat" }))

    expect(calls).toBe(0)
    expect(view.message.description).toBe("a cat")
    expect(view.image?.source).toBe("original")
  })

  test("a slow description is pending, and saves once it finishes", async () => {
    const account = fakeAccount(async () => {
      await Bun.sleep(120)
      return "a slow cat"
    })
    const view = await mediaViewer(account.deps).view(image("CAT"), "text")

    expect(view.descriptionStatus).toBe("pending")
    expect(view.image).toBeNull()
    await Promise.all(account.background)
    expect(account.saved.get("CAT")).toBe("a slow cat")
  })

  test("a failed description explains why without affecting access to the original", async () => {
    const account = fakeAccount(async () => {
      throw new Error("model overloaded")
    })
    const viewer = mediaViewer(account.deps)
    const view = await viewer.view(image("CAT"), "text")

    expect(view).toMatchObject({
      descriptionStatus: "unavailable",
      descriptionError: "model overloaded",
      image: null,
    })
    expect((await viewer.view(image("CAT"))).image?.source).toBe("original")
  })

  test("a broken configuration shows on the image without a call", async () => {
    const account = fakeAccount('DESCRIBE_MODEL must be one of … or "off", not "gpt".')
    const view = await mediaViewer(account.deps).view(image("CAT"), "text")

    expect(view.descriptionError).toStartWith("DESCRIBE_MODEL must be")
    expect(view.image).toBeNull()
  })

  test("a failed download shows the preview and says why", async () => {
    const account = fakeAccount(undefined, { failDownload: "the phone did not upload it again" })
    const view = await mediaViewer(account.deps).view(image("OLD"))

    expect(view.image).toEqual({ bytes: PREVIEW, mimetype: "image/jpeg", source: "thumbnail" })
    expect(view.notice).toBe("the original image is unavailable: the phone did not upload it again")
    expect(account.saved.size).toBe(0)
  })

  test("an image too large to show is described and shown by its preview", async () => {
    const account = fakeAccount(async () => "a poster", { fileBytes: 4_000_000 })
    const view = await mediaViewer(account.deps).view(image("BIG"))

    expect(view.image?.source).toBe("thumbnail")
    expect(view.notice).toBe("the image is too large to show (4.0 MB)")
    expect(view.message.description).toBe("a poster")
  })

  test("a file too large to download is not downloaded", async () => {
    const account = fakeAccount()
    const big = image("HUGE", {
      media: {
        mimetype: "image/png",
        fileName: null,
        bytes: 30_000_000,
        seconds: null,
        width: null,
        height: null,
      },
    })
    const view = await mediaViewer(account.deps).view(big)

    expect(account.downloaded).toEqual([])
    expect(view.notice).toBe("the original image is unavailable: the file is too large (30.0 MB)")
  })

  test("a sticker shows without a description, and descriptions can be off", async () => {
    const off = fakeAccount(null)
    const photo = await mediaViewer(off.deps).view(image("CAT"))
    const described = fakeAccount()
    const sticker = await mediaViewer(described.deps).view(image("STK", { kind: "sticker" }))

    expect(photo.image?.source).toBe("original")
    expect(photo.message.description).toBeNull()
    expect(sticker.image?.source).toBe("original")
    expect(described.saved.size).toBe(0)
  })

  test("a video shows its preview without downloading", async () => {
    const account = fakeAccount()
    const view = await mediaViewer(account.deps).view(image("VID", { kind: "video" }))

    expect(view.image?.source).toBe("thumbnail")
    expect(account.downloaded).toEqual([])
  })

  test("targeted audio is text-only even if a client rejects mixed responses", async () => {
    const account = fakeAccount()
    const viewer = mediaViewer(account.deps)
    const view = await viewer.view(voice("V"))
    expect(view.original).toBeUndefined()
    expect(view.message.transcript).toBe("hello")
    const fallback = await viewer.view(voice("V"), "text")
    expect(fallback).toMatchObject({ image: null, message: { transcript: "hello" } })
    expect(fallback.original).toBeUndefined()
    expect(account.downloaded).toEqual([])
  })

  test("audio and pictures sent as documents use their own decoders without changing the message kind", async () => {
    const account = fakeAccount()
    const saved: string[] = []
    const viewer = mediaViewer({
      ...account.deps,
      transcripts: voiceTranscripts({
        speech: async (file) => "heard " + new TextDecoder().decode(file.bytes),
        fetchAudio: (message) => account.deps.fetchMedia(message),
        save: (message, text) => saved.push(message.id + " " + text),
        waitUntil: (p) => account.deps.waitUntil(p),
      }),
    })
    const song = { ...voice("recording", 200, "audio/mp4"), kind: "document" as const }
    const photo = image("photo", { kind: "document" })
    const audio = await viewer.view(song)
    expect(audio.message.kind).toBe("document")
    expect(audio.original).toBeUndefined()
    expect(audio.message.transcript).toBe("heard recording")
    expect((await viewer.view(photo)).image?.mimetype).toBe("image/jpeg")
    const text = await viewer.view(audio.message, "text")
    expect(text.message.kind).toBe("document")
    expect(text.message.transcript).toBe("heard recording")
    expect(saved).toEqual(["recording heard recording"])
    expect((await viewer.view(photo, "text")).message.description).toBe("a photo of photo")
  })

  test("cached voice, silence and deleted files do not trigger downloads or inference", async () => {
    const account = fakeAccount()
    const viewer = mediaViewer({
      ...account.deps,
      transcripts: voiceTranscripts({
        speech: async () => {
          throw new Error("unexpected model call")
        },
        fetchAudio: (message) => account.deps.fetchMedia(message),
        save: () => {},
        waitUntil: () => {},
      }),
    })
    for (const mode of ["auto", "text"] as const) {
      const cached = await viewer.view({ ...voice("A"), transcript: "saved" }, mode)
      expect(cached.message.transcript).toBe("saved")
      expect(cached.original).toBeUndefined()
      const silent = await viewer.view({ ...voice("B"), transcript: "" }, mode)
      expect(silent.message.transcriptStatus).toBe("no_speech")
      for (const message of [voice("A"), image("I"), pdf("D")])
        expect(
          await viewer.view({ ...message, deleted: true }, mode).catch((error: unknown) => error),
        ).toBeInstanceOf(Error)
    }
    expect(account.downloaded).toEqual([])
  })

  test("audio is always text and the PDF inline limit applies to actual bytes", async () => {
    for (const size of [3_750_000, 3_750_001]) {
      const account = fakeAccount(null, { fileBytes: size })
      const transcripts = voiceTranscripts({
        fetchAudio: (message) => account.deps.fetchMedia(message),
        save: (message, text) => account.saved.set(message.id, text),
        waitUntil: (job) => account.deps.waitUntil(job),
        speech: async (file) => String(file.bytes.length),
      })
      const viewer = mediaViewer({
        ...account.deps,
        transcripts,
        documents: async (file) => String(file.bytes.length),
      })
      const speech = await viewer.view(voice("voice"))
      const document = await viewer.view(pdf("file"))
      expect(speech.original).toBeUndefined()
      expect(speech.message.transcript).toBe(String(size))
      if (size === 3_750_000) {
        expect(document.original?.bytes.length).toBe(size)
        expect(account.saved.size).toBe(1)
      } else {
        expect(document.original).toBeUndefined()
        expect(document.text).toBe(String(size))
      }
      expect(account.downloaded).toEqual(["voice", "file"])
    }
  })

  test("unsupported audio and large notes go directly to the transcript path", async () => {
    const account = fakeAccount()
    const viewer = mediaViewer(account.deps)
    for (const message of [voice("A", 10, "audio/amr"), voice("B", 4_000_000)]) {
      const view = await viewer.view(message)
      expect(view.original).toBeUndefined()
      expect(view.message.transcript).toBe("hello")
    }
    expect(account.downloaded).toEqual([])
  })

  test("disabled transcription reports unavailable without fetching the recording", async () => {
    const account = fakeAccount(null)
    const transcripts = voiceTranscripts({
      speech: null,
      fetchAudio: (message) => account.deps.fetchMedia(message),
      waitUntil: (job) => account.deps.waitUntil(job),
      save: () => {},
    })
    const viewer = mediaViewer({ ...account.deps, transcripts })
    expect((await viewer.view(voice("V"))).message).toMatchObject({
      transcriptStatus: "unavailable",
      transcriptError: "Transcription is disabled.",
    })
    expect((await viewer.view(pdf("PDF"))).original?.mimetype).toBe("application/pdf")
    expect((await viewer.view(image("P"))).image?.source).toBe("original")
    expect((await viewer.view(image("P"), "text")).descriptionStatus).toBe("unavailable")
    expect((await viewer.view(voice("V"), "text")).message.transcriptStatus).toBe("unavailable")
    expect(account.downloaded).toEqual(["PDF", "P"])
  })

  test("a saved document prefix is never mistaken for the full document", async () => {
    const account = fakeAccount()
    const text = "x".repeat(8_000) + "details on the next page"
    const viewer = mediaViewer({ ...account.deps, documents: async () => text })
    const view = await viewer.view({ ...pdf("D"), description: text.slice(0, 8_000) }, "text")
    expect(view.text).toBe(text)
    expect(account.downloaded).toEqual(["D"])
  })

  test("a PDF is delivered intact, text fallback saves the result and reuses short documents", async () => {
    const account = fakeAccount()
    const read: { name: string; mimetype: string }[] = []
    const viewer = mediaViewer({
      ...account.deps,
      documents: async (file) => {
        read.push({ name: file.name, mimetype: file.mimetype })
        return "# Proposta\n\nValor: 30 mil"
      },
    })
    const raw = await viewer.view(pdf("PDF"))
    expect(raw.original?.mimetype).toBe("application/pdf")
    expect(read).toEqual([])
    expect(account.saved.size).toBe(0)
    const view = await viewer.view(pdf("PDF"), "text")
    expect(read).toEqual([{ name: "a.pdf", mimetype: "application/pdf" }])
    expect(view).toMatchObject({ image: null, text: "# Proposta\n\nValor: 30 mil" })
    expect(account.saved.get("PDF")).toBe("# Proposta\n\nValor: 30 mil")
    const again = await viewer.view({ ...pdf("PDF"), description: view.text ?? null }, "text")
    expect(again.text).toBe(view.text)
    expect(read).toHaveLength(1)
    expect(account.downloaded).toHaveLength(2)
  })

  test("a message without viewable media is refused, and so is a document where none are read", async () => {
    const viewer = mediaViewer(fakeAccount().deps)
    for (const message of [pdf("PDF"), archivedMessage("T", { kind: "text", text: "hi" })]) {
      const failure = await viewer.view(message, "text").catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(Error)
    }
  })
})

describe("descriptions", () => {
  test("a line the model repeats is kept once", () => {
    expect(tidyDescription(" Rua à noite.\n\n一風堂\n一風堂\n一風堂\nラーメン ")).toBe(
      "Rua à noite.\n\n一風堂\nラーメン",
    )
  })

  test("the prompt names the configured language, English when none is", () => {
    expect(describePrompt("pt")).toContain("Write in Portuguese.")
    expect(describePrompt(null)).toContain("Write in English.")
  })
})
