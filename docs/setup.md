# Set up a WhatsApp MCP server

Choose **one** install path. The [browser](#install-in-a-browser) uses Cloudflare's hosted build. The [CLI](#install-from-a-terminal) is for a trusted computer where the owner keeps their password. If an agent has [Cloudflare MCP](cloudflare-mcp.md), it can check the account and bindings before and after either path.

Use a fresh Worker name and an existing Workers Paid account with a `workers.dev` subdomain. If Cloudflare asks you to activate a plan, [review costs](costs.md) first. The owner handles credentials and the phone. Anyone with the server password can manage all account labels on that Worker.

## Install in a browser

1. Open [Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/Leundai/whatsapp-mcp). Select the intended account. If needed, finish Workers onboarding and choose a `workers.dev` subdomain. These names appear in URLs. Use names without personal details.
2. Connect your Git provider and create a **private copy** for the deployment. Choose an unused Worker name. A new name can also avoid a conflict if you already have a GitHub fork called `whatsapp-mcp`.
3. Use your password manager to generate a long unique password (at least 16 characters). Enter it directly in the **SECRET** field in Cloudflare. Keep OAuth, five-minute visits and UTC. Leave webhook tools off.
4. Review the target and deploy. The [Cloudflare deployment button](https://developers.cloudflare.com/workers/platform/deploy-buttons/) copies the source, provisions resources and builds with Wrangler. Let the hosted build use the repository root and the normal Wrangler deploy command. Do not run the interactive installer in CI.
5. Open the Worker URL from the successful deployment and continue with [verification](#verify-before-pairing).

Keep your private copy and its automatic deploy settings separate from the public fork. Check the configured production branch before pushing changes.

## Install from a terminal

Use [Bun](https://bun.sh) 1.4+ and [Node.js](https://nodejs.org/) 22.19+ on the owner's computer. The pinned Wrangler runs through Node. This first step has no Cloudflare writes.

```sh
git clone https://github.com/Leundai/whatsapp-mcp.git
cd whatsapp-mcp
bun install --frozen-lockfile
bun run setup --json
```

Look for `build_verified`. If Wrangler isn't authenticated, run `bun run wrangler login` and complete the browser login privately. For multiple accounts, select the intended one by setting `CLOUDFLARE_ACCOUNT_ID` in the local environment. Avoid sending the output of `wrangler whoami` to a chat.

Once the owner has authorized a **new** deployment, run the following **once**.

```sh
bun run setup --deploy --json
```

The installer chooses a random Worker name. To specify a fresh name, include `--name your-new-worker` on that same command. It checks for an existing deployment, generates a random password, uploads the bundle and runs signed-out checks. The availability check is a point-in-time lookup. Do not run competing deployments with the same name.

| Output                         | Meaning and next step                                                                                                   |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `verified`                     | The signed-out checks passed. Open the returned `dashboard` URL privately.                                              |
| `deployed_unverified` (exit 2) | The upload succeeded but verification is pending. Wait for DNS or find the URL in Cloudflare. Run only the check below. |
| `stopped` (exit 1)             | Read the reason. If upload was attempted, inspect the existing deployment before retrying. Preserve both local files.   |

Only the owner should open `~/.config/whatsapp-mcp/<name>.secret.json`. Save its `SECRET` value in a password manager. The generated `wrangler.local.jsonc` stores the deployment target separately from the tracked template. Keep that file private. Neither file belongs in Git. On Windows, use the home directory of the user who ran setup and verify file access permissions.

## Verify before pairing

From the project root, replace the example URL with your **own** Worker origin. The checker accepts a root, dashboard or MCP URL on `workers.dev`. No token, password or query string is needed.

```sh
bun run check:deployment https://your-worker.your-subdomain.workers.dev
```

It makes 12 signed-out GETs with no redirects. It checks the landing page, privacy headers, account-specific OAuth discovery and access controls. It does not authenticate, initiate pairing or list chats. If you only have a browser, use a private window. On the same Worker origin, check these paths.

| Path                                                          | Expected when signed out                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `/`                                                           | Redirects to the password page at `/accounts/personal`                   |
| `/.well-known/oauth-authorization-server/accounts/personal`   | JSON with `issuer` equal to your full dashboard URL                      |
| `/.well-known/oauth-protected-resource/accounts/personal/mcp` | JSON with `resource` equal to your MCP URL                               |
| `/accounts/personal/mcp` and `/accounts/personal/status`      | HTTP 401. Check the status in the Network panel if the page looks blank. |

Stop if a signed-out visitor can see account data. For custom domains, verify manually on the intended domain and use it consistently for OAuth.

## Connect your assistant

1. The owner signs in privately at `/accounts/personal` with the server password, then chooses **Link WhatsApp**. On the intended phone, open **Linked devices → Link a device** and scan the code on the dashboard. Keep the phone online during the first sync.
2. Copy **MCP endpoint**. It ends in `/accounts/personal/mcp`. In Dot, ChatGPT, Claude or another client that supports remote MCP with OAuth, add the URL as a Streamable HTTP server. The exact controls depend on the client. No API key is needed. The dashboard includes commands for [Codex](https://developers.openai.com/codex/mcp/), Claude Code and pi.
3. In the browser check the Worker domain, client and callback host. Choose **Review only**. An OAuth app name can be self-reported. Deny unexpected requests.
4. Run only `get_diagnostics`. Check `access: review`, `linked: true`, `webhook_access: off` and `read_receipts: false`. Report `sync_state` and any action in `next_step`. Reading the inbox is optional and should wait for an actual request.

For example, in [Codex CLI](https://developers.openai.com/codex/cli/reference/) replace the example URL with the copied endpoint and use an unused local server name.

```sh
codex mcp add whatsapp --url https://your-worker.your-subdomain.workers.dev/accounts/personal/mcp
codex mcp login whatsapp
```

## Try it locally

After installing dependencies, run `bun run test:local` for an isolated simulation with a fake inbox. To explore the sign-in page interactively, use the commands below.

```sh
bun run setup --local
bun run dev
```

Open the loopback address Wrangler prints. The owner can find the generated local password in the ignored `.dev.vars`. No real account is needed. **Link WhatsApp** starts a real pairing flow, even locally. Normal Wrangler dev sessions can also contact Workers AI. The automated local tests remove that binding.

## Upgrade and recovery

- **Existing install** — use its original Worker, deployment method, Durable Object class and migration history, OAuth KV binding, password and account path. Never run first-install setup over it. Different labels select different archives. Replacing bindings can strand existing sessions.
- **Hosted build** — review changes in the private deployment repository, retain its resource configuration, test locally and deploy through the configured production branch.
- **CLI install** — review upstream changes and merge any needed configuration changes into the ignored `wrangler.local.jsonc`. Verify the account, Worker name and bindings privately. Build with `bun run wrangler deploy --config wrangler.local.jsonc --dry-run`. For a confirmed update only, use `bun run wrangler deploy --config wrangler.local.jsonc --keep-vars --strict`. Check the deployment URL again. Avoid deploying the generic template over a live account.
- **Unconfirmed upload** — check Workers & Pages for the exact name. If present, verify the route and the bindings described in [Cloudflare MCP](cloudflare-mcp.md). Keep the password file. If no Worker exists, check for partially provisioned resources, fix the cause and use a fresh checkout and fresh name. Never delete storage to fix a login.
- **OAuth fails but the device is linked** — reconnect the MCP client to the same URL and complete browser authorization. A refresh token can expire after 30 idle days. Existing grants keep their previous permissions. Reauthorize deliberately when changing access and verify with diagnostics.
- **Sync looks stale** — standby is expected with visits. Check `linked`, `sync_state`, `caught_up` and `last_sync_at`. Give automatic reconnects time. Only relink the original phone when the device really is unlinked. **Erase** deletes the archive.
- **Missing audio or PDF** — use the [text fallback](tools.md#media). **Uncertain send** — [look up the original attempt](tools.md#sending) before any action.

## Development checks

| Command                | Coverage                                                                                                                                                   |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run setup --help` | Install paths and JSON mode                                                                                                                                |
| `bun run check`        | Binding types, TypeScript, lint, formatting, unit tests, simulated deployment, media, socket recovery, send concurrency and restarts                       |
| `bun run test:local`   | Isolated local Workers, OAuth, refresh, discovery, permissions, pagination, unread counts and send receipts                                                |
| `bun run test:ui`      | Local tests plus browser checks in English, Spanish and Portuguese. Requires Chrome or `bunx playwright install chromium` with `BROWSER_CHANNEL=chromium`. |
| `bun audit`            | Dependency advisories                                                                                                                                      |

The tests use synthetic credentials and messages. Keep generated browser screenshots in ignored `.wrangler/`. Changes to the public template may require `bun run types` to refresh the binding declarations. Never run that command against a private configuration you plan to publish.
