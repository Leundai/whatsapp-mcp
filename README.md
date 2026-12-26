# WhatsApp MCP

Connect a remote MCP client to your own WhatsApp archive on Cloudflare. Catch up on unread chats, find receipts, transcribe a voice note or draft a reply. **New OAuth connections start in Review only.** Your assistant can read private content, but it cannot send messages or mark chats as read in this mode.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Leundai/whatsapp-mcp)

[Agent instructions](AGENTS.md) · [Cloudflare MCP](docs/cloudflare-mcp.md) · [Terminal setup](docs/setup.md#install-from-a-terminal) · [Tools](docs/tools.md) · [Costs](docs/costs.md)

## Ask an agent to set it up

Copy this into an agent with Cloudflare MCP, a browser or a terminal.

```text
Help me install https://github.com/Leundai/whatsapp-mcp following AGENTS.md.
Use Cloudflare MCP if available. Start with read-only checks. Use a fresh
Worker and leave existing deployments alone. Confirm the account and costs
with me before creating resources. Use OAuth and Review only. Leave webhooks off.
I'll enter credentials and scan the QR code privately. Give me my dashboard
and MCP URLs. Verify with get_diagnostics only. Don't open chats or send.
```

## Set it up yourself

Have your phone, GitHub account and a Cloudflare account ready. This guide uses [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/), starting at **US$5 per account per month**. [Usage can add charges](docs/costs.md). To try it without a cloud account or phone, [run the local demo checks](docs/setup.md#try-it-locally).

1. **Deploy.** Click [Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/Leundai/whatsapp-mcp). Choose a new Worker name and a private repository. Save a unique password of at least 16 characters in your password manager and enter it in Cloudflare's `SECRET` field. Leave the other defaults in place.
2. **Link your phone.** Open your new Worker URL. It opens `/accounts/personal`. Sign in, select **Link WhatsApp** and use **Linked devices → Link a device** on your phone to scan the code. Keep the password and QR out of chat.
3. **Connect your assistant.** Copy **MCP endpoint** from the dashboard. Add it as a remote Streamable HTTP server with OAuth in a compatible client. Check the app and destination in the browser and select **Review only**. [Detailed instructions and troubleshooting](docs/setup.md#connect-your-assistant).
4. **Verify privately.** Ask the assistant to run the following check. Expect `access: review`, `linked: true` and `read_receipts: false`. Standby is normal between sync visits.

> Run only get_diagnostics. Report my access, link and sync state. Don't read chats, send messages or change anything.

<details>
<summary>Preview the permission screen with an example client</summary>

![Example OAuth screen showing Review only selected and Read and write available separately](docs/review-only.png)

</details>

## What to try next

| Ask your assistant                                        | What happens                                                                                             |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| “Summarize unread questions and leave them unread.”       | A brief includes short previews and sync status.                                                         |
| “Which direct chats might need a reply?”                  | Follow-ups include chats you already opened. You decide which still need attention.                      |
| “What did my assistant look at?”                          | A separate review history shows messages returned to assistants.                                         |
| “What did that voice note say?”                           | Opening one note returns text or a clear transcription status, including in clients that drop audio.     |
| “Read this invoice and draft a reply. Wait for approval.” | The connector can return images and PDFs, with text extraction on request. Drafts stay in the assistant. |

Sending requires a separate **Read and write** grant. [Duplicate protection and send status](docs/tools.md#sending) help after timeouts. Optional [webhooks](docs/tools.md#webhooks) send events to a destination you control. Browsing and search work without them.

## Before you link

This is an independent, unofficial linked-device integration. It uses [Baileyrs](https://www.npmjs.com/package/@oxidezap/baileyrs). WhatsApp can change or revoke linked-device access. Use an account you are authorized to manage.

The Worker stores linked-device credentials and searchable history in your Cloudflare account. Authorized clients receive the data they request. Optional conversions can send content to Workers AI. Unlinking keeps the archive. Read the [privacy and security guide](SECURITY.md) before connecting an assistant or sharing logs.

## Project

Independent fork of [felipeadeildo/whatsapp-mcp](https://github.com/felipeadeildo/whatsapp-mcp) based on [v1.4.0](https://github.com/felipeadeildo/whatsapp-mcp/commit/5bc34ea57277a449ab626fa7b5b67ad7bd56b474). Modified on 2026-12-26. This fork adds guided deployment, permissions for each app, review history, paging, media fallbacks, send recovery and usage diagnostics. The dashboard supports English, Spanish and Portuguese.

[GPL-3.0](LICENSE) · [Development and tests](docs/setup.md#development-checks) · [Design history](docs/adr)
