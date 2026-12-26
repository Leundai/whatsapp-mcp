import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider"
import { z } from "zod"

import { type AuthConfig, allowsApiKey, allowsOAuth, readAuthConfig } from "./auth/config"
import { type AccountOAuth, SCOPE, accountOAuth } from "./auth/oauth"
import { consentPage, failurePage, signInPage } from "./auth/pages"
import { bearerToken, sameSecret } from "./auth/secret"
import { hasSession, sessionCookie } from "./auth/session"
import { toBase64 } from "./bytes"
import { errorText } from "./errors"
import { downloadAttachment } from "./mcp/attachments"
import { serveMcp } from "./mcp/handler"
import { pairingPage, SCRIPT } from "./pairing-page"
import { requestLang } from "./text"
import { isoTime } from "./webhooks/events"
import { presentDelivery, presentWebhook, WebhookCreate, WebhookUpdate } from "./webhooks/schema"
import { readWebhookTools } from "./webhooks/config"

export { WhatsAppAccount } from "./account"

const ACCOUNT_ID = "[a-z0-9-]{1,64}"
const ACCOUNT_ROUTE = new RegExp(`^/accounts/(${ACCOUNT_ID})(?:/(.+))?$`)
// Served by the account's Durable Object; see src/api/rest.ts.
const API_RESOURCES: ReadonlySet<string> = new Set(["me", "messages", "chats", "groups", "send"])
const WEBHOOK_ROUTE = /^webhooks(?:\/(wh_[0-9a-f]{32})(\/test)?)?$/
const WELL_KNOWN_ROUTE = new RegExp(
  `^/\\.well-known/(oauth-protected-resource|oauth-authorization-server)/accounts/(${ACCOUNT_ID})(/mcp)?$`,
)

const REST_METHODS: Record<string, string> = {
  status: "GET",
  reviews: "GET",
  "send-checks": "GET",
  start: "POST",
  logout: "POST",
  erase: "POST",
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const response = await dispatch(request, env, ctx)
    // Stream MCP responses unchanged, including any transport-specific headers.
    if (new URL(request.url).pathname.endsWith("/mcp")) return response
    const result = new Response(response.body, response)
    result.headers.set("cache-control", "private, no-store")
    result.headers.set("referrer-policy", "same-origin")
    result.headers.set("x-content-type-options", "nosniff")
    result.headers.set("x-frame-options", "DENY")
    if (result.headers.get("content-type")?.startsWith("text/html")) {
      const hash = toBase64(
        new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(SCRIPT))),
      )
      result.headers.set(
        "content-security-policy",
        "default-src 'none'; script-src 'sha256-" +
          hash +
          "'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      )
    }
    return result
  },
} satisfies ExportedHandler<Env>

async function dispatch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const config = readAuthConfig(env)
  if (typeof config === "string") return new Response(config, { status: 500 })
  const url = new URL(request.url)

  if ((url.pathname === "/" || url.pathname === "/admin") && request.method === "GET") {
    return Response.redirect(new URL("/accounts/personal", url).href, 302)
  }
  const wellKnown = WELL_KNOWN_ROUTE.exec(url.pathname)
  if (wellKnown) {
    const [, document, accountId = "", mcpSuffix] = wellKnown
    const isResource = document === "oauth-protected-resource"
    if (!allowsOAuth(config.mode) || isResource !== Boolean(mcpSuffix)) return notFound()
    const oauth = accountOAuth(url.origin, accountId, config)
    return (isResource ? oauth.resource : oauth.authorization).fetch(request, env, ctx)
  }

  const match = ACCOUNT_ROUTE.exec(url.pathname)
  if (!match) return notFound()
  const [, accountId = "", action = ""] = match
  const origin = request.headers.get("origin")
  if (
    request.method !== "GET" &&
    origin &&
    origin !== url.origin &&
    !["mcp", "oauth/register", "oauth/token"].includes(action)
  ) {
    return new Response("Use the account page to perform this action.", { status: 403 })
  }
  const oauth = allowsOAuth(config.mode) ? accountOAuth(url.origin, accountId, config) : null

  switch (action) {
    case "":
      if (request.method !== "GET") return methodNotAllowed()
      if (!(await hasSession(request, config.secret))) {
        return html(signInPage({ lang: requestLang(request), accountId, next: url.pathname }))
      }
      return html(pairingPage(accountId, config.mode, requestLang(request)))
    case "login":
      return signIn(request, env, config, accountId)
    case "mcp/attachment":
      if (await hasSession(request, config.secret))
        return downloadAttachment(request, env, accountId)
      if (oauth) return oauth.resource.fetch(request, env, ctx)
      if (!(await hasBearerSecret(request, config))) return unauthorized()
      return downloadAttachment(request, env, accountId)
    case "mcp":
      if (oauth) return oauth.resource.fetch(request, env, ctx)
      if (!(await hasBearerSecret(request, config))) return unauthorized()
      return serveMcp(request, env, ctx, accountId)
    case "authorize":
      if (!oauth) return notFound()
      return authorize(request, env, config, accountId, oauth)
    case "oauth/token":
    case "oauth/register":
      if (!oauth) return notFound()
      return oauth.authorization.fetch(request, env, ctx)
    default:
      if (action === "webhooks" || action.startsWith("webhooks/")) {
        return webhooks(request, env, config, accountId, action)
      }
      if (API_RESOURCES.has(action.split("/")[0] ?? "")) {
        return serveApi(request, env, config, accountId, action, url.search)
      }
      return rest(request, env, config, accountId, action)
  }
}

async function rest(
  request: Request,
  env: Env,
  config: AuthConfig,
  accountId: string,
  action: string,
): Promise<Response> {
  const expectedMethod = REST_METHODS[action]
  if (!expectedMethod) return notFound()
  const allowed =
    (await hasSession(request, config.secret)) || (await hasBearerSecret(request, config))
  if (!allowed) return unauthorized()
  if (request.method !== expectedMethod) return methodNotAllowed()

  const account = env.ACCOUNT.getByName(accountId)
  try {
    switch (action) {
      case "status":
        return Response.json(
          await account.overview(new URL(request.url).searchParams.get("daily") === "true"),
        )
      case "send-checks":
      case "reviews": {
        const params = new URL(request.url).searchParams
        const offset = z.coerce
          .number()
          .int()
          .min(0)
          .max(action === "reviews" ? 500 : 100000)
          .safeParse(params.get("offset") ?? 0)
        if (!offset.success) return Response.json({ error: "Invalid page" }, { status: 400 })
        if (action === "send-checks")
          return Response.json(await account.unconfirmedSends(offset.data))
        return Response.json(
          await account.reviews({
            offset: offset.data,
            limit: 8,
            unread_only: params.get("unread") === "true",
          }),
        )
      }
      case "start":
        return Response.json(await account.start())
      case "logout":
        return Response.json(await account.logout())
      case "erase":
        return Response.json(await account.erase())
      default:
        return notFound()
    }
  } catch (error) {
    return Response.json({ error: String(error) }, { status: 500 })
  }
}

// Same credentials as the rest of the API. The object answers with its own status
// codes, so a refusal such as an edit after WhatsApp's window keeps its `code`.
async function serveApi(
  request: Request,
  env: Env,
  config: AuthConfig,
  accountId: string,
  action: string,
  search: string,
): Promise<Response> {
  const allowed =
    (await hasBearerSecret(request, config)) || (await hasSession(request, config.secret))
  if (!allowed) return unauthorized()
  const account = env.ACCOUNT.getByName(accountId)
  return account.fetch(new Request(`https://account/${action}${search}`, request))
}

// Webhooks are managed with the same credentials as the rest of the API: the
// pairing page's session or the SECRET as a Bearer token.
async function webhooks(
  request: Request,
  env: Env,
  config: AuthConfig,
  accountId: string,
  action: string,
): Promise<Response> {
  const route = WEBHOOK_ROUTE.exec(action)
  if (!route) return notFound()
  const bearer = await hasBearerSecret(request, config)
  if (!bearer && !(await hasSession(request, config.secret))) return unauthorized()
  const [, id, test] = route
  const account = env.ACCOUNT.getByName(accountId)
  const method = request.method

  try {
    if (!id) {
      if (method === "GET") {
        const list = await account.listWebhooks()
        return Response.json({ webhooks: list.map((webhook) => presentWebhook(webhook, isoTime)) })
      }
      if (method !== "POST") return methodNotAllowed()
      const body = WebhookCreate.safeParse(await request.json().catch(() => null))
      if (!body.success) return badRequest(z.prettifyError(body.error))
      const created = await settle(
        account.createWebhook(body.data, accountId, bearer ? "api" : "page"),
      )
      if (!created.ok) return badRequest(created.error)
      return Response.json(
        { webhook: presentWebhook(created.value.webhook, isoTime), secret: created.value.secret },
        { status: 201 },
      )
    }
    if (test) {
      if (method !== "POST") return methodNotAllowed()
      const attempt = await account.testWebhook(id)
      return attempt ? Response.json(attempt) : webhookNotFound(id)
    }
    switch (method) {
      case "GET": {
        const found = await account.getWebhook(id)
        if (!found) return webhookNotFound(id)
        return Response.json({
          webhook: presentWebhook(found.webhook, isoTime),
          deliveries: found.deliveries.map((delivery) => presentDelivery(delivery, isoTime)),
        })
      }
      case "PATCH": {
        const body = WebhookUpdate.safeParse(await request.json().catch(() => null))
        if (!body.success) return badRequest(z.prettifyError(body.error))
        const updated = await settle(account.updateWebhook(id, body.data))
        if (!updated.ok) return badRequest(updated.error)
        if (!updated.value) return webhookNotFound(id)
        const { webhook, secret } = updated.value
        return Response.json({
          webhook: presentWebhook(webhook, isoTime),
          ...(secret ? { secret } : {}),
        })
      }
      case "DELETE":
        return (await account.deleteWebhook(id))
          ? new Response(null, { status: 204 })
          : webhookNotFound(id)
      default:
        return methodNotAllowed()
    }
  } catch (error) {
    return Response.json({ error: String(error) }, { status: 500 })
  }
}

// What the account refused, such as an 11th webhook or a chat it cannot resolve.
async function settle<T>(
  work: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await work }
  } catch (error) {
    return { ok: false, error: errorText(error) }
  }
}

function badRequest(error: string): Response {
  return Response.json({ error }, { status: 400 })
}

function webhookNotFound(id: string): Response {
  return Response.json({ error: `webhook ${id} not found` }, { status: 404 })
}

async function hasBearerSecret(request: Request, config: AuthConfig): Promise<boolean> {
  const token = bearerToken(request)
  return allowsApiKey(config.mode) && token !== null && (await sameSecret(token, config.secret))
}

// The only form that takes the secret, so it is rate limited per IP.
async function signIn(
  request: Request,
  env: Env,
  config: AuthConfig,
  accountId: string,
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed()
  const form = await request.formData()
  const next = accountPath(request, accountId, formText(form, "next"))
  const lang = requestLang(request)

  const ip = request.headers.get("cf-connecting-ip") ?? "unknown"
  const { success } = await env.SIGN_IN_LIMIT.limit({ key: ip })
  if (!success) return html(signInPage({ lang, accountId, next, error: "tooMany" }), 429)
  if (!(await sameSecret(formText(form, "secret"), config.secret))) {
    return html(signInPage({ lang, accountId, next, error: "wrong" }), 401)
  }
  return new Response(null, {
    status: 303,
    headers: { location: next, "set-cookie": await sessionCookie(config.secret) },
  })
}

// Only paths of this account, so the sign-in form cannot redirect to another site.
function accountPath(request: Request, accountId: string, next: string): string {
  const origin = new URL(request.url).origin
  const base = `/accounts/${accountId}`
  if (!URL.canParse(next || base, origin)) return base
  const target = new URL(next || base, origin)
  const inside = target.pathname === base || target.pathname.startsWith(`${base}/`)
  return target.origin === origin && inside ? target.pathname + target.search : base
}

async function authorize(
  request: Request,
  env: Env,
  config: AuthConfig,
  accountId: string,
  oauth: AccountOAuth,
): Promise<Response> {
  const lang = requestLang(request)
  const url = new URL(request.url)
  if (!(await hasSession(request, config.secret))) {
    return html(signInPage({ lang, accountId, next: url.pathname + url.search }))
  }
  const api = oauth.authorization.getOAuthApi(env)

  try {
    if (request.method === "GET") {
      const authRequest = await api.parseAuthRequest(request)
      const details = await api.describeConsent(authRequest)
      const consent = await api.beginConsent(authRequest)
      consent.headers.set("content-type", "text/html; charset=utf-8")
      const page = consentPage({
        lang,
        accountId,
        details,
        handle: consent.handle,
        canManageHooks: readWebhookTools(env.WEBHOOK_TOOLS) === "manage",
      })
      return new Response(page, { headers: consent.headers })
    }
    if (request.method !== "POST") return methodNotAllowed()

    const form = await request.formData()
    const handle = formText(form, "handle")
    if (form.get("decision") !== "approve") {
      const denied = await api.denyConsent(request, handle)
      return new Response(null, { status: 302, headers: denied.headers })
    }
    const approved = await api.approveConsent(request, handle, { scope: [SCOPE] })
    // Only an explicit, unambiguous choice can authorize writes. Forms opened
    // before an upgrade and missing or conflicting choices stay review-only.
    const choices = form.getAll("access")
    const access = choices.length === 1 && !form.has("review_only") ? choices[0] : "review"
    const manageHooks = access === "manage" && readWebhookTools(env.WEBHOOK_TOOLS) === "manage"
    const reviewOnly = access !== "standard" && !manageHooks
    const { redirectTo } = await api.completeAuthorization({
      request: approved.request,
      userId: "owner",
      metadata: {},
      scope: [SCOPE],
      props: {
        accountId,
        reviewOnly,
        manageHooks,
      },
    })
    approved.headers.set("location", redirectTo)
    return new Response(null, { status: 302, headers: approved.headers })
  } catch (error) {
    if (error instanceof AuthorizationError) {
      // redirectTo is set only once the library has checked the client's redirect URI.
      if (error.redirectTo) return Response.redirect(error.redirectTo, 302)
      return html(failurePage(lang, error.description), 400)
    }
    if (error instanceof CimdFetchError) {
      return html(failurePage(lang, "This app could not be verified."), 400)
    }
    throw error
  }
}

function formText(form: FormData, name: string): string {
  const value = form.get(name)
  return typeof value === "string" ? value : ""
}

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } })
}

function notFound(): Response {
  return new Response("not found", { status: 404 })
}

function methodNotAllowed(): Response {
  return Response.json({ error: "method not allowed" }, { status: 405 })
}

function unauthorized(): Response {
  return Response.json({ error: "unauthorized" }, { status: 401 })
}
