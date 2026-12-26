import type { McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"
import type { WhatsAppAccount } from "../account"
import { SERVER_VERSION, type ToolActivity } from "../assistant"
import type { ServerOptions } from "./server"

type Account = DurableObjectStub<WhatsAppAccount>

// Only fixed outcome labels may leave a media response for diagnostics.
// An MCP success by itself does not tell us whether any speech was returned.
function audioStatus(data: unknown): ToolActivity["audio_status"] {
  if (!data || typeof data !== "object") return undefined
  const fields = "message" in data ? data.message : data
  if (!fields || typeof fields !== "object") return undefined
  if ("transcript" in fields && typeof fields.transcript === "string" && fields.transcript)
    return "ready"
  if (!("transcript_status" in fields)) return undefined
  switch (fields.transcript_status) {
    case "no_speech":
    case "unavailable":
    case "pending":
      return fields.transcript_status
    default:
      return undefined
  }
}

function response(data: Record<string, unknown>) {
  return {
    structuredContent: data,
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  }
}

export function sendResponse(result: Awaited<ReturnType<WhatsAppAccount["assistantSend"]>>) {
  return { ...response({ ...result }), isError: "error" in result }
}

export function registerExperience(server: McpServer, account: Account, options: ServerOptions) {
  server.server.use("tools/list", async (request, ctx, next) => {
    const result = await next(request, ctx)
    options.discovered()
    return result
  })
  server.server.use("tools/call", async (request, ctx, next) => {
    const name = request.params?.name
    // Only a registered server tool name may reach logs. Skip all arguments,
    // message content, error bodies, OAuth identifiers and caller-supplied IDs.
    const tool = typeof name === "string" && server.toolInputSchemaJson(name) ? name : "unknown"
    const started = Date.now()
    const reference = crypto.randomUUID().slice(0, 12)
    let ok = false
    let audio: ToolActivity["audio_status"]
    try {
      // An older client might still have this in its cached list of tools.
      if (name === "mark_as_read") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text:
                "Marking chats as read is unavailable to assistants. WhatsApp unread status is unchanged. Use get_assistant_reviews to review earlier activity. Reference " +
                reference +
                ".",
            },
          ],
        }
      }
      const result = await next(request, ctx)
      ok = result.isError !== true
      if (ok && (tool === "get_attachment" || tool === "view_media")) {
        audio = audioStatus(result.structuredContent)
        if (
          !audio &&
          Array.isArray(result.content) &&
          result.content.some((block) => block.type === "audio")
        )
          audio = "original"
      }
      if (!ok && Array.isArray(result.content)) {
        return {
          ...result,
          content: [
            ...result.content,
            {
              type: "text",
              text:
                "Reference " +
                reference +
                (["send_message", "send_attachment", "forward_attachment"].includes(tool)
                  ? ". If the outcome is uncertain, use get_send_status and check the chat. Do not automatically resend."
                  : ". Use get_diagnostics for connection issues."),
            },
          ],
        }
      }
      return result
    } finally {
      const at = Date.now()
      const activity: ToolActivity = { tool, ok, at, ms: at - started, reference }
      if (audio) activity.audio_status = audio
      console.info({ event: "mcp_tool", ...activity })
      options.record(activity)
    }
  })

  server.registerTool(
    "get_inbox_brief",
    {
      title: "Catch up on WhatsApp",
      description:
        "Start here for a WhatsApp inbox summary. Returns unread chats by default, short recent previews in chronological order, reply IDs and sync state. Set unread_only=false to include read chats. No read receipts, downloads or transcription. Previews may include read messages for context.",
      inputSchema: z.object({
        unread_only: z.boolean().default(true),
        type: z.enum(["all", "direct", "groups"]).default("all"),
        limit: z.number().int().min(1).max(15).default(6),
        offset: z.number().int().min(0).default(0),
        messages_per_chat: z.number().int().min(1).max(5).default(3),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => response({ ...(await account.inbox(input)) }),
  )

  server.registerTool(
    "get_assistant_reviews",
    {
      title: "See which WhatsApp messages assistants fetched",
      description:
        "Recent messages returned to MCP assistants, newest review first. Each entry shows the current preview, the last way it was accessed and the chat's current WhatsApp unread count. Never marks messages as read or refreshes this history. Covers up to 500 unique messages over 7 days across all assistants.",
      inputSchema: z.object({
        chat: z.string().min(1).optional().describe("Chat JID or full phone number"),
        unread_only: z
          .boolean()
          .default(false)
          .describe("Only chats that still have unread messages"),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(50).default(12),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => response({ ...(await account.reviews(input)) }),
  )

  server.registerTool(
    "get_follow_ups",
    {
      title: "Review possible WhatsApp follow-ups",
      description:
        "Direct, non-archived chats where the other person wrote last, including chats already read. Oldest first within the past 7 days by default. No read receipts, downloads or transcription. A message may already be handled. Check context and separate suggestions from facts.",
      inputSchema: z
        .object({
          days: z.number().int().min(1).max(30).default(7),
          min_age_minutes: z.number().int().min(0).max(43200).default(0),
          already_read_only: z
            .boolean()
            .default(false)
            .describe("Only chats with zero unread messages"),
          limit: z.number().int().min(1).max(15).default(8),
          offset: z.number().int().min(0).default(0),
          messages_per_chat: z.number().int().min(1).max(5).default(3),
        })
        .refine((input) => input.min_age_minutes < input.days * 1440, {
          message: "min_age_minutes must be shorter than the selected window.",
        }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => response({ ...(await account.followUps(input)) }),
  )

  server.registerTool(
    "get_diagnostics",
    {
      title: "Check WhatsApp and the MCP connection",
      description:
        "Check sync, tool failures, retries, webhooks, 24-hour send status and 30 days of aggregate activity. Recent audio_status shows whether the server returned text, even if a client lost the file. Includes local usage estimates for this number only. Never report these as a Cloudflare invoice. Excludes chats and credentials.",
      inputSchema: z.object({
        include_daily: z
          .boolean()
          .default(false)
          .describe(
            "Include daily UTC counts for up to 30 days. Only active dates since tracking began are available.",
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ include_daily }) => {
      const report = await account.diagnostics(include_daily)
      return response({
        ...report,
        version: SERVER_VERSION,
        webhook_access: options.webhookTools,
        access: options.reviewOnly ? "review" : "standard",
        read_receipts: false,
        mcp: "This request reached the authenticated MCP server.",
        next_step:
          report.state === "open"
            ? report.caught_up
              ? "WhatsApp is connected and caught up."
              : "Wait for pending messages to finish syncing."
            : report.sync_state === "standby"
              ? "Standby. Read the inbox to refresh it. Keep the phone linked."
              : report.linked
                ? "Keep the phone linked while automatic retries run. Results may be stale."
                : "Open the account page and link the original phone. Keep the archive.",
      })
    },
  )

  for (const [name, title, text] of [
    [
      "follow_up_review",
      "Find conversations worth revisiting",
      "Use get_follow_ups for the last week. Check the context of possible unanswered questions. Flag anything that might have been resolved by phone. Show chat, time and a suggested draft in the customer's language for my approval. Send nothing.",
    ],
    [
      "inbox_review",
      "Review unread WhatsApp chats",
      "Use get_inbox_brief. Check caught_up before reporting a clear inbox. Use saved text first. Open only relevant voice notes, images or PDFs with view_media. Read the audio transcript or report its status. If an image or PDF is unreadable, request mode=text once. Summarize unread chats in my language, group questions and time-sensitive requests, and cite the chat and time. Check the full context before suggesting a reply. Send nothing.",
    ],
    [
      "connection_check",
      "Check the WhatsApp connector",
      "Use get_diagnostics. Tell me when sync was last confirmed. Summarize any failed requests, reconnects or duplicates in the available 30-day history. Explain whether my link, sync or webhook delivery needs attention. Give the least disruptive next step. Change nothing.",
    ],
  ] as const) {
    server.registerPrompt(name, { title, description: text }, () => ({
      messages: [{ role: "user", content: { type: "text", text } }],
    }))
  }
}
