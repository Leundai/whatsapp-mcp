// Run against a disposable local Wrangler instance only. No live device required.
import assert from "node:assert/strict"
import { root, secret } from "./local-test-env.mjs"
import { randomBytes, createHash } from "node:crypto"

import { pagingCheck } from "./paging.mjs"
import { receiptCheck } from "./receipts.mjs"

const nameOfAccount = "local-check-" + randomBytes(4).toString("hex")
const base = root + "/accounts/" + nameOfAccount
const resource = base + "/mcp"
const redirect_uri = "http://127.0.0.1:9989/callback"
const post = (path, form, cookie = "") =>
  fetch(base + path, {
    method: "POST",
    body: new URLSearchParams(form),
    headers: { cookie },
    redirect: "manual",
  })
const cookieOf = (r) =>
  r.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ")
const session = await post("/login", { secret })
assert.equal(session.status, 303)
const cookie = cookieOf(session)
const page = await fetch(base, { headers: { cookie, "accept-language": "es-MX" } })
const html = await page.text()
assert(html.includes("Vincula tu WhatsApp"))
const script = html.match(/<script>([\s\S]+?)<\/script>/)[1]
assert(
  page.headers
    .get("content-security-policy")
    .includes(createHash("sha256").update(script).digest("base64")),
)
assert.equal((await fetch(resource, { method: "POST" })).status, 401)
assert.equal((await fetch(base + "/status", { headers: { cookie } })).status, 200)
assert.equal((await fetch(base + "/reviews")).status, 401)
assert.equal((await fetch(base + "/status?daily=true")).status, 401)
const initial = await (await fetch(base + "/status?daily=true", { headers: { cookie } })).json()
assert.deepEqual(initial.diagnostics.operations.daily, [])
assert.equal(initial.diagnostics.last_sync_at, null)
assert.equal(initial.diagnostics.usage.runtime.always_on, false)
assert(initial.diagnostics.usage.database_bytes > 0)
assert.equal((await fetch(base + "/reviews?offset=-1", { headers: { cookie } })).status, 400)
assert.equal((await fetch(base + "/reviews", { headers: { cookie } })).status, 200)

let standard
const hooks = process.env.WA_TEST_HOOKS === "manage"
for (const access of ["missing", "conflict", "standard", "manage", "review"]) {
  const manage = access === "manage" && hooks
  const review = access !== "standard" && !manage
  const registration = await fetch(base + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Local QA",
      redirect_uris: [redirect_uri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  })
  const { client_id, error_description } = await registration.json()
  assert(client_id, error_description)
  const code_verifier = randomBytes(48).toString("base64url")
  const code_challenge = createHash("sha256").update(code_verifier).digest("base64url")
  const auth =
    "/authorize?" +
    new URLSearchParams({
      client_id,
      resource,
      redirect_uri,
      scope: "whatsapp offline_access",
      response_type: "code",
      code_challenge,
      code_challenge_method: "S256",
      state: "local-check",
    })
  const prompt = await fetch(base + auth, { headers: { cookie }, redirect: "manual" })
  const consent = await prompt.text()
  assert.equal(prompt.status, 200)
  assert(consent.includes('name="access" value="review" checked'))
  assert(consent.includes('name="access" value="standard"'))
  assert.equal(consent.includes('name="access" value="manage"'), hooks)
  const handle = consent.match(/name="handle" value="([^"]+)"/)?.[1]
  assert(handle)
  const fields = new URLSearchParams({ handle, decision: "approve" })
  if (access === "conflict") {
    fields.append("access", "standard")
    fields.append("access", "review")
  } else if (access !== "missing") {
    fields.append("access", access)
  }
  const accepted = await post(auth, fields, cookie + "; " + cookieOf(prompt))
  assert.equal(accepted.status, 302)
  const code = new URL(accepted.headers.get("location")).searchParams.get("code")
  assert(code)
  const issued = await (
    await post("/oauth/token", {
      client_id,
      resource,
      redirect_uri,
      code_verifier,
      code,
      grant_type: "authorization_code",
    })
  ).json()
  assert(issued.access_token, issued.error_description)
  assert(issued.refresh_token)
  const token = await (
    await post("/oauth/token", {
      client_id,
      resource,
      refresh_token: issued.refresh_token,
      grant_type: "refresh_token",
    })
  ).json()
  assert(token.access_token, token.error_description)
  let id = 0
  const rpc = async (method, params, reject = false) => {
    const r = await fetch(resource, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token.access_token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    })
    assert.equal(r.status, 200)
    const txt = await r.text()
    const { result, error } = JSON.parse(txt.match(/^data: (.+)$/m)?.[1] ?? txt)
    if (reject) {
      assert(error || result.isError, "Expected the tool to be rejected")
      return error?.message ?? result.content[0].text
    }
    assert(!error, error?.message)
    assert(!result.isError, result.content?.[0]?.text)
    return result
  }
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "local", version: "1" },
  })
  const { tools } = await rpc("tools/list", {})
  const names = tools.map((t) => t.name)
  const media = tools.find((tool) => tool.name === "view_media")
  assert.equal(media.annotations.readOnlyHint, true)
  assert.equal(media.inputSchema.properties.mode.default, "auto")
  assert.deepEqual(media.inputSchema.properties.mode.enum, ["auto", "text"])
  const download = tools.find((tool) => tool.name === "get_attachment")
  assert.equal(download.annotations.readOnlyHint, true)
  assert.equal(download.inputSchema.properties.mode.default, "auto")
  assert.deepEqual(download.inputSchema.properties.mode.enum, ["auto", "original"])
  for (const name of [
    "get_attachment",
    "view_media",
    "get_status",
    "get_inbox_brief",
    "get_follow_ups",
    "get_assistant_reviews",
    "get_diagnostics",
    "get_send_status",
  ])
    assert(names.includes(name), name)
  assert.equal(names.includes("create_webhook"), manage)
  assert.equal(names.includes("list_webhooks"), hooks)
  assert(!names.includes("mark_as_read"))
  const rejected = async (name, args) => rpc("tools/call", { name, arguments: args }, true)
  assert.match(
    await rejected("mark_as_read", { chat: "1234@lid" }),
    /not found|unknown|unavailable|not registered/i,
  )
  for (const tool of [
    "send_message",
    "send_attachment",
    "forward_attachment",
    "edit_message",
    "delete_message",
    "mark_as_read",
    "react_to_message",
    "save_contact",
    "remove_contact",
    "load_older_messages",
  ]) {
    assert.equal(names.includes(tool), !review && tool !== "mark_as_read", tool)
  }
  if (review) {
    assert(tools.every((tool) => tool.annotations?.readOnlyHint === true))
    assert.match(
      await rejected("send_message", { to: "1234@lid", text: "local sample" }),
      /not found|unknown|unavailable|not registered/i,
    )
    assert.match(
      await rejected("create_webhook", {
        url: "https://example.com/inactive",
        events: ["account.connection"],
      }),
      /not found|unknown|unavailable|not registered/i,
    )
  }
  const headers = { authorization: "Bearer " + token.access_token }
  for (const path of [
    "/reviews",
    "/status",
    "/send-checks",
    "/messages/status",
    "/chats/1234%40lid/read",
  ]) {
    assert.equal(
      (await fetch(base + path, { headers, method: path.endsWith("read") ? "POST" : "GET" }))
        .status,
      401,
    )
  }
  assert.equal((await fetch(root + "/accounts/another-local/mcp", { headers })).status, 401)
  const call = async (name, args = {}) =>
    JSON.parse((await rpc("tools/call", { name, arguments: args })).content[0].text)
  const status = await call("get_status")
  assert.equal(status.linked, false)
  assert.equal(status.read_receipts, false)
  assert.equal(status.access, review ? "review" : "standard")
  assert.equal(status.webhook_access, hooks ? (manage ? "manage" : "read") : "off")
  if (review && access !== "review") continue
  assert.equal((await call("get_profile")).self, true)
  assert.equal(
    (await call("get_send_status", { idempotency_key: "never-seen" })).status,
    "not_found",
  )
  assert.match(await rejected("get_send_status", {}), /exactly one/)
  assert.equal(tools.find((t) => t.name === "get_send_status").annotations.readOnlyHint, true)
  assert.deepEqual((await call("list_chats")).chats, [])
  const prompts = await rpc("prompts/list", {})
  assert.equal(prompts.prompts.length, 3)
  assert.equal((await rpc("prompts/get", { name: "inbox_review" })).messages.length, 1)
  const brief = await call("get_inbox_brief")
  assert.equal(brief.caught_up, false)
  assert(brief.warning)
  assert.deepEqual(brief.chats, [])
  const report = await call("get_diagnostics")
  assert.equal(report.version, "2.7.1")
  assert.equal(report.sync_state, "unlinked")
  assert.equal(report.operations.daily, undefined)
  const withHistory = await call("get_diagnostics", { include_daily: true })
  assert(withHistory.operations.daily.length > 0)
  assert.equal(withHistory.usage.ai.estimated_neurons, 0)
  assert.equal(withHistory.usage.ai.local_limit, 9000)
  for (const name of ["get_messages", "get_message_context"]) {
    assert.equal(
      tools.find((t) => t.name === name).inputSchema.properties.transcribe.default,
      false,
    )
  }
  assert(report.tools.some((row) => row.tool === "get_status" && row.ok))
  assert(report.last_discovery_at > 0 && report.last_tool_success_at > 0)
  assert(!JSON.stringify(report).includes("1234@lid"))
  assert(report.tools.length <= 6)
  assert(!("me" in report || "owner" in report || "qrSvg" in report))
  const follow = await call("get_follow_ups")
  assert.equal(follow.read_receipts, false)
  assert(follow.warning)
  assert.deepEqual(follow.chats, [])
  const reviews = await call("get_assistant_reviews")
  assert.deepEqual(reviews.messages, [])
  const messages = await call("get_messages", { chat: "1234@lid", transcribe: false })
  assert.equal(messages.next_before_message_id, null)
  assert.equal(messages.includes_latest, false)
  assert(messages.warning)
  assert.match(
    await rejected("get_messages", {
      chat: "1234@lid",
      before_message_id: "not-there",
      transcribe: false,
    }),
    /cursor/,
  )
  assert(
    (
      await call("get_message_context", {
        chat: "1234@lid",
        message_id: "missing",
        transcribe: false,
      })
    ).warning,
  )
  assert((await call("search_messages", { query: "fixture" })).warning)
  if (manage) {
    const { webhook } = await call("create_webhook", {
      url: "https://example.com/unused",
      events: ["account.connection"],
    })
    assert.equal((await call("get_webhook", { id: webhook.id })).webhook.id, webhook.id)
    await call("delete_webhook", { id: webhook.id })
  }
  if (hooks) assert.deepEqual((await call("list_webhooks")).webhooks, [])
  if (access === "standard") standard = { call, rejected }
  if (review) {
    await pagingCheck(nameOfAccount, call, async () =>
      (await fetch(base + "/reviews", { headers: { cookie } })).json(),
    )
    await receiptCheck(nameOfAccount, cookie, standard, call)
  }
  console.log(
    "Local OAuth refresh + MCP OK",
    status.access,
    status.webhook_access,
    names.length,
    "tools",
  )
}
