import { createMcpHandler } from "agents/mcp/server"

import type { ToolActivity } from "../assistant"
import { readWebhookTools } from "../webhooks/config"
import { createServer } from "./server"

export async function serveMcp(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  accountId: string,
  manageHooks = true,
  reviewOnly = false,
): Promise<Response> {
  const webhookTools = readWebhookTools(env.WEBHOOK_TOOLS)
  if (typeof webhookTools !== "string") {
    return new Response(webhookTools.error, { status: 500 })
  }
  const account = env.ACCOUNT.getByName(accountId)
  // MCP discovery and diagnostics must still work when WhatsApp is down.
  const { origin, pathname: route } = new URL(request.url)
  const options = {
    reviewOnly,
    discovered() {
      ctx.waitUntil(
        account.recordDiscovery().catch(() => {
          console.warn({ event: "mcp_discovery_unavailable" })
        }),
      )
    },
    record(activity: ToolActivity) {
      ctx.waitUntil(
        account.recordTool(activity).catch(() => {
          console.warn({ event: "mcp_activity_unavailable" })
        }),
      )
    },
    endpoint: origin + route,
    accountId,
    timeZone: env.TIMEZONE,
    webhookTools:
      webhookTools === "manage" && (!manageHooks || reviewOnly) ? ("read" as const) : webhookTools,
  }
  return createMcpHandler(() => createServer(account, options), { route })(request, env, ctx)
}
