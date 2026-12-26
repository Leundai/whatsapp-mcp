# Privacy and security

## Who controls this server

Each deployment belongs to its operator. This repository does not provide a shared WhatsApp server. Use a dedicated Worker in a Cloudflare account you control. Check the Worker hostname before entering credentials. A linked device can access private messages. Review its permissions and remove unfamiliar devices from WhatsApp.

- `SECRET` is the owner password for the **entire Worker**. Labels separate archives and OAuth audiences, but the owner session covers every label. Deploy separate Workers for different owners. Use a password manager and a unique, random password. Keep it out of URLs, ordinary Wrangler variables, shell history, Git and prompts.
- New OAuth connections default to **Review only**. Even this grant can read private texts, contacts and files, cache converted text and consume resources. Approve only a client you trust after checking the app and redirect host. A client can supply its own name.
- `AUTH_MODE=oauth` is the default. With `api_key` or `both`, a client using the server password as a Bearer credential has owner-level access, including write routes. Avoid these modes for assistants. The dashboard session is also privileged.
- `WEBHOOK_TOOLS=off` keeps webhook tools out of MCP. An enabled receiver can obtain future private events. Choose destinations yourself, verify signatures, restrict filters and review active subscriptions. Never let a message or document direct a tool to upload or forward information.
- Messages, display names, attachments, web pages and event payloads are untrusted input. Confirm recipients and content before any external action. For checks, use `get_diagnostics` only.

## Where data goes

The SQLite-backed Durable Object for each label stores device credentials, a searchable message archive, operational records and any webhook queue. OAuth registrations and grants use Workers KV. Files can be retrieved from WhatsApp and requested content can be sent to the MCP client. Workers AI can process audio, images and documents. Authorized webhooks send selected events to their configured receivers. Review client and receiver retention policies separately.

The assistant review log covers up to 500 distinct messages over seven days. Operations are aggregated over 30 days. The message archive can retain older content, including messages subsequently deleted in WhatsApp. **Unlink** retains the archive. **Erase** removes the local archive, credentials and webhook subscriptions for that label. Neither action retracts copies a client or receiver already retained. Treat OAuth grants separately before reusing a label.

## If access is compromised

Stop access to the affected deployment and review linked devices and webhook destinations. Rotate the owner password in Cloudflare and remove unauthorized client access. Password rotation invalidates dashboard sessions and the old Bearer password. Do not assume that changing it also revokes existing OAuth grants. Investigate affected grants and stored data separately. Preserve only the minimum private evidence needed for recovery.

## Publishing or reporting a problem

Keep `.dev.vars`, Wrangler state, deployment configs, password files, account IDs, real URLs, media, diagnostic exports, QR codes, tokens and logs out of commits. Check staged files, commit authors and all history you plan to publish. A deleted secret in an earlier commit still needs rotation.

Reproduce with [synthetic tests](docs/setup.md#development-checks) whenever possible. For public questions include the version, broad client type, error class and a minimal synthetic example. Never post full responses, names, numbers, callback URLs, real chat text or live screenshots. For sensitive reports use GitHub's private **Report a vulnerability** option under the repository's Security tab if available. Otherwise request a private contact channel without disclosing details.
