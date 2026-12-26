# Cloudflare costs and usage

This setup targets [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/), which starts at **US$5 per Cloudflare account per month**. Other workloads share the included usage. There is no hard monthly spending cap in the connector.

## Keep usage low

- Start with **one** Worker and one linked account label. Leave `VISIT_MINUTES=5`. The device connects periodically, catches up and can sleep between uses. Repeated reads can keep it awake longer.
- Keep webhook subscriptions disabled unless a receiver needs live updates. An enabled webhook or `VISIT_MINUTES=0` keeps a linked account online continuously. `WEBHOOK_TOOLS=off` hides management tools but does not disable existing subscriptions.
- Use `get_inbox_brief` or a normal history read to scan. Open only the attachments you need. Request bulk transcription only deliberately.
- Check the [billable usage dashboard](https://developers.cloudflare.com/billing/understand/usage-based-billing/) for the whole account. Review Workers, Durable Objects, KV, storage, logs, builds and Workers AI. Additional projects and linked devices also count.

## What the dashboard measures

The account page and `get_diagnostics` show local counters, the SQLite size, usage estimates and up to 30 days of aggregate activity. Use `get_diagnostics` with `include_daily: true` for daily totals. These estimates cover a single connector and exclude other projects, client-side model costs and some conversions. Only Cloudflare can report account billing.

| Indicator | How to interpret it                                                                                                                                                                                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime   | A continuously active 128 MB object for 31 days projects to about 342,835 GB-s using the connector's 0.128 GB estimate. [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) lists 400,000 GB-s per month included on Workers Paid. Sleep and traffic affect actual duration.   |
| AI today  | [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) lists 10,000 neurons per day at no charge across the account. This connector limits estimated voice and image work to 9,000 neurons per linked account per UTC day. Reservations, model measurements and other workloads can differ. |
| Database  | The local SQLite size is one part of storage. It excludes OAuth KV, backups and other objects.                                                                                                                                                                                                                            |
| Requests  | Local tool, reconnect, retry and send counts help explain activity. A tool call can involve several billable operations.                                                                                                                                                                                                  |

## Optional AI settings

Set `TRANSCRIBE_MODEL` or `DESCRIBE_MODEL` to `off` to disable the corresponding voice or image inference. Leave `TRANSCRIBE_LANGUAGE` empty for automatic detection. Set `DESCRIBE_LANGUAGE` to choose the description language. Defaults and supported models are in [wrangler.jsonc](../wrangler.jsonc). Saved text remains in the archive. Document conversion is separate and can still use Workers AI. For file-only retrieval use `get_attachment` with `mode: "original"`.

If the local AI budget is exhausted, use saved text or wait until 00:00 UTC. Avoid repeated conversion attempts. Check provider pricing before adding numbers, enabling a live receiver or changing models.
