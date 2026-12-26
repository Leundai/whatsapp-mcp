import type { CallToolResult, McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"
import type { WhatsAppAccount } from "../account"
import { cleanName, inlineType, key, prepareAttachment, sendFile } from "../attachments"
import { type MediaFile, toBase64 } from "../bytes"
import { sendResponse } from "./experience"

const params = z.object({ chat: z.string().min(1), message_id: z.string().min(1) })
const sendHints = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
}

export function textFallback(chat: string, id: string) {
  return { name: "view_media", arguments: { chat, message_id: id, mode: "text" } }
}

// Never place base64 in text, structuredContent, a data URL or an unauthenticated
// link. The resource URI identifies the embedded file locally.
export function mediaBlock(
  file: MediaFile,
  chat: string,
  id: string,
  fileName: string,
): CallToolResult["content"][number] {
  const { bytes, mimetype: mimeType } = file
  const type = inlineType(mimeType)
  if (type === "image" || type === "audio") return { type, mimeType, data: toBase64(bytes) }
  const uri =
    "whatsapp://attachment/" + [chat, id, cleanName(fileName)].map(encodeURIComponent).join("/")
  if (mimeType.startsWith("text/") || mimeType === "application/json")
    return { type: "resource", resource: { uri, mimeType, text: new TextDecoder().decode(bytes) } }
  return { type: "resource", resource: { uri, mimeType, blob: toBase64(bytes) } }
}

export function registerAttachments(
  server: McpServer,
  account: DurableObjectStub<WhatsAppAccount>,
  endpoint: string,
  reviewOnly: boolean,
) {
  server.registerTool(
    "get_attachment",
    {
      title: "Open an attachment",
      description:
        "Download the original and a protected link up to 8 MiB. Audio includes a saved or new transcript by default. Read transcript or transcript_status even if no player appears. Use view_media for a text-only audio result. Excludes deleted and view-once files.",
      inputSchema: params.extend({
        mode: z
          .enum(["auto", "original"])
          .default("auto")
          .describe(
            "Auto includes text for audio and may use Workers AI. Original skips transcription and returns just the file and its details.",
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ chat, message_id, mode }) => {
      const { data, mimetype, fileName, kind, speech } = await account.getAttachment(
        chat,
        message_id,
        true,
        mode,
      )
      const link = new URL(endpoint + "/attachment")
      link.search = new URLSearchParams({ chat, message_id }).toString()
      const details = {
        file_name: fileName,
        mime_type: mimetype,
        bytes: data.byteLength,
        kind,
        download_url: link.href,
        download_requires: "Owner session or account OAuth token",
        ...(speech
          ? {
              transcript_status: speech.transcriptStatus ?? "ready",
              ...(speech.transcript ? { transcript: speech.transcript } : {}),
              ...(speech.transcriptError ? { transcript_error: speech.transcriptError } : {}),
            }
          : {}),
        ...(!speech && ["voice", "audio", "image", "document"].includes(kind)
          ? { if_unreadable: textFallback(chat, message_id) }
          : {}),
      }
      return {
        ...(speech ? { structuredContent: details } : {}),
        content: [
          { type: "text", text: JSON.stringify(details) },
          mediaBlock({ bytes: data, mimetype }, chat, message_id, fileName),
        ],
      }
    },
  )
  if (reviewOnly) return
  server.registerTool(
    "send_attachment",
    {
      title: "Send a file or photo",
      description:
        "Send one user-provided file up to 8 MiB. Use file for a client upload or data_base64 with mime_type. Auto selects JPEG/PNG photos, MP4 video, audio or a document. Voice requires Ogg/Opus. Keep the same idempotency_key. Check get_send_status after a timeout. Never invent file URLs or bytes.",
      inputSchema: sendFile,
      annotations: sendHints,
      _meta: { "openai/fileParams": ["file"] },
    },
    async (input) =>
      sendResponse(
        await account.assistantSend({ type: "upload", input: await prepareAttachment(input) }),
      ),
  )
  server.registerTool(
    "forward_attachment",
    {
      title: "Forward an attachment",
      description:
        "Forward a WhatsApp file with its caption to the confirmed destination. Maximum 8 MiB. Excludes view-once and deleted media. Keep the same idempotency_key. Check get_send_status after a timeout.",
      inputSchema: params.extend({
        to: z.string().min(1),
        idempotency_key: key,
        expected_latest_id: z
          .string()
          .min(1)
          .optional()
          .describe("Reviewed latest ID of the destination chat"),
      }),
      annotations: sendHints,
    },
    async (input) => sendResponse(await account.assistantSend({ type: "forward", input })),
  )
}

export async function downloadAttachment(
  request: Request,
  env: Env,
  accountId: string,
  assistant = false,
): Promise<Response> {
  if (request.method !== "GET") return new Response(null, { status: 405 })
  const input = params.safeParse(Object.fromEntries(new URL(request.url).searchParams))
  if (!input.success) return new Response("Expected chat and message_id", { status: 400 })
  try {
    const file = await env.ACCOUNT.getByName(accountId).getAttachment(
      input.data.chat,
      input.data.message_id,
      assistant,
    )
    return new Response(file.data, {
      headers: {
        "content-type": file.mimetype,
        "content-disposition":
          "attachment; filename*=UTF-8''" +
          encodeURIComponent(file.fileName).replaceAll("'", "%27"),
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      },
    })
  } catch {
    return new Response("Attachment unavailable. Check the connection and file size.", {
      status: 404,
    })
  }
}
