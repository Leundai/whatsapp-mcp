// Verify a fresh installation before anyone signs in. Never supply credentials,
// follow redirects, pair a device, list chats or make a tools/call request.
import { pathToFileURL } from "node:url"

class CheckError extends Error {}

export function publicError(error) {
  return error instanceof CheckError
    ? error.message
    : "Could not verify the Worker. Check its address, route, deployment and OAuth settings."
}

export function endpoints(input) {
  const url = URL.parse(input)
  const local = url?.protocol === "http:" && url.hostname === "127.0.0.1" && url.port
  const hosted =
    url?.protocol === "https:" &&
    !url.port &&
    /^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname)
  const path = url?.pathname.match(/^\/(?:accounts\/([a-z0-9-]{1,64})(?:\/mcp)?\/?)?$/)
  if (
    !url ||
    (!hosted && !local) ||
    !path ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[\\\s]/.test(input)
  ) {
    throw new CheckError(
      "Use a clean https://<worker>.<subdomain>.workers.dev URL, optionally ending in /accounts/<label>/mcp.",
    )
  }
  const account = "/accounts/" + (path[1] ?? "personal")
  const dashboard = url.origin + account
  return { account, dashboard, mcp: dashboard + "/mcp", origin: url.origin }
}

export async function verifyDeployment(input, request = fetch) {
  const { origin, account, dashboard, mcp } = endpoints(input)
  let checks = 0
  async function check(path, expected) {
    const r = await request(origin + path, {
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      signal: AbortSignal.timeout(10000),
    })
    checks++
    if (r.status !== expected) {
      throw new CheckError(
        "Unexpected HTTP " +
          r.status +
          " at " +
          path +
          ". Expected " +
          expected +
          ". Check your Worker name, SECRET and OAuth settings.",
      )
    }
    return r
  }
  const root = await check("/", 302)
  if (root.headers.get("location") !== origin + "/accounts/personal")
    throw new CheckError("Unexpected home redirect.")
  const signIn = await check(account, 200)
  if (
    signIn.headers.get("x-frame-options") !== "DENY" ||
    !signIn.headers.get("cache-control")?.includes("no-store") ||
    !signIn.headers.get("content-security-policy")?.includes("frame-ancestors 'none'") ||
    !(await signIn.text()).includes('type="password"')
  ) {
    throw new CheckError("The expected private sign-in page was missing.")
  }
  const issuer = await (
    await check("/.well-known/oauth-authorization-server" + account, 200)
  ).json()
  const resource = await (
    await check("/.well-known/oauth-protected-resource" + account + "/mcp", 200)
  ).json()
  if (
    issuer.issuer !== dashboard ||
    resource.resource !== mcp ||
    !resource.authorization_servers?.includes(dashboard)
  )
    throw new CheckError("OAuth discovery points to a different account.")
  for (const route of [
    "/status",
    "/status?daily=true",
    "/reviews",
    "/messages/status",
    "/send-checks",
    "/mcp",
    "/mcp/attachment",
    "/webhooks",
  ]) {
    await check(account + route, 401)
  }
  return {
    status: "verified",
    checks,
    dashboard,
    mcp,
    next: "The owner can now sign in, link a phone and authorize the MCP client in review-only mode.",
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await verifyDeployment(process.argv[2])
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    // Never echo the URL or an upstream response body.
    console.error(publicError(error))
    process.exitCode = 1
  }
}
