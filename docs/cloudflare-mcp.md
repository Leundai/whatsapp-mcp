# Set up with Cloudflare MCP

The [Cloudflare API MCP server](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/) at `https://mcp.cloudflare.com/mcp` can check a Cloudflare account. It is separate from the WhatsApp MCP endpoint you are installing. The owner signs in to Cloudflare privately. If there are several accounts, use `whoami` and let the owner select the target. Do not copy account details into an issue.

## 1. Check the name first

Use the following function as the **code** input to Cloudflare's `execute` tool, with the selected account. Change only the Worker name if needed. Every API request here is a GET. It returns check results and setup links, leaving tokens, binding values, account IDs and namespace IDs out of the response.

<!-- prettier-ignore -->
```js
async () => {
  const name = "whatsapp-mcp"
  if (!/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(name)) return { status: "invalid_name" }
  const base = "/accounts/" + accountId + "/workers"
  const worker = base + "/scripts/" + name
  const get = async (path) => (await cloudflare.request({ method: "GET", path })).result
  let settings
  try {
    settings = await get(worker + "/settings")
  } catch (error) {
    if (/\b(10007|10090)\b/.test(String(error)) && /404/.test(String(error))) {
      return {
        status: "name_available",
        deploy:
          "https://deploy.workers.cloudflare.com/?url=https://github.com/Leundai/whatsapp-mcp",
      }
    }
    return {
      status: "cannot_check_name",
      next: "Check Workers read access and the selected account.",
    }
  }
  const has = (key, type, value) =>
    settings?.bindings?.some(
      (b) => b.name === key && b.type === type && (value === undefined || b.text === value),
    ) === true
  const checks = {
    account: has("ACCOUNT", "durable_object_namespace"),
    oauthStorage: has("OAUTH_KV", "kv_namespace"),
    password: has("SECRET", "secret_text"),
    rateLimit: has("SIGN_IN_LIMIT", "ratelimit"),
    ai: has("AI", "ai"),
    oauthOnly: has("AUTH_MODE", "plain_text", "oauth"),
    hooksOff: has("WEBHOOK_TOOLS", "plain_text", "off"),
  }
  const existing = { status: "name_in_use", checks, next: "Do not overwrite this Worker." }
  if (!Object.values(checks).every(Boolean)) return existing
  try {
    const route = await get(worker + "/subdomain")
    const domain = await get(base + "/subdomain")
    if (!route.enabled || !/^[a-z0-9-]+$/.test(domain.subdomain)) return existing
    const dashboard = "https://" + name + "." + domain.subdomain + ".workers.dev/accounts/personal"
    return { status: "bindings_present", checks, dashboard, mcp: dashboard + "/mcp" }
  } catch {
    return { ...existing, next: "Check the workers.dev route in the dashboard." }
  }
}
```

## 2. Create a fresh installation

- **name_available** means the name was unused at check time. Confirm the intended account and Workers Paid plan with the owner. Use the [Deploy to Cloudflare button](https://deploy.workers.cloudflare.com/?url=https://github.com/Leundai/whatsapp-mcp). Cloudflare clones this repository, builds TypeScript and WebAssembly, provisions the bindings and runs the SQLite migration. Have the owner enter a new password into the **SECRET** field privately and keep the new repository private. Use OAuth and five-minute visits. Leave webhook tools off for the first test. Check the final Worker name.
- **name_in_use** or **bindings_present** means a Worker already exists. Never assume it belongs to this installation just because the name or bindings match. For a new install choose a fresh name. For a known existing install keep its name, secret, resources and account label.
- **cannot_check_name** means there is no reliable availability result. Use the dashboard to check the chosen account. A permissions error is not evidence that a name is free.

The API tool cannot fetch and compile a GitHub repository inside `execute`. Use the hosted build above or the [terminal setup](setup.md). Never ask for a Cloudflare token or server password in chat. Do not paste the TypeScript entry point into an upload call.

## 3. Verify and hand off

Run the same function again. For a new install expect **bindings_present**. If you have a terminal, run `bun run check:deployment <dashboard-url>`. Otherwise open the sign-in page, check the account-specific OAuth discovery URLs in [setup.md](setup.md#verify-before-pairing), and verify that signed-out requests to the MCP endpoint return HTTP 401. A matching binding list alone cannot verify a phone link.

Give the owner the dashboard and MCP URLs. The owner signs in, scans the QR code inside WhatsApp and approves **Review only**. The QR code and passwords stay out of chat and screenshots. Ask the newly connected WhatsApp MCP to run **get_diagnostics** once. Report access, link state and sync state only. Never send a test message.
