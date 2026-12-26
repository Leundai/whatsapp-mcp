// Synthetic deployment tests. No network, personal home directory or real token.
import assert from "node:assert/strict"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { runInNewContext } from "node:vm"
import { endpoints, publicError, verifyDeployment } from "./check-deployment.mjs"
import { chooseAccount, publicConfig, setup } from "./setup.mjs"

const dir = mkdtempSync(join(tmpdir(), "whatsapp-test-"))
const home = join(dir, "test-home")
const id = "a".repeat(32)
const name = "test-connector"
const host = "https://" + name + ".sample.workers.dev"
const config = Bun.JSONC.parse(readFileSync("wrangler.jsonc", "utf8"))
const info = { loggedIn: true, accounts: [{ id }] }
const ownerFile = join(home, ".config", "whatsapp-mcp", name + ".secret.json")
const localFile = join(dir, ".dev.vars")
const savedConfig = join(dir, "wrangler.local.jsonc")
const calls = []
let nameCheck = { ok: false, diagnostic: "Permission denied" }
const run = (args, selected) => {
  calls.push(args)
  if (args.includes("--dry-run")) return { ok: true }
  if (args[0] === "whoami") return { ok: true, output: JSON.stringify(info) }
  assert.equal(selected, id)
  if (args[0] === "deployments") return nameCheck
  assert.equal(args[0], "deploy")
  assert(args.includes("--strict") && args.includes("--keep-vars"))
  assert.equal(args[args.indexOf("--secrets-file") + 1], ownerFile)
  assert.equal(args[args.indexOf("--config") + 1], "wrangler.local.jsonc")
  return { ok: true, output: "private-build-output\n " + host + "\n" }
}
const attempt = (options) =>
  setup(options, run, dir, home, id, async (origin) => {
    assert.equal(origin, host)
    return { status: "verified", dashboard: host + "/accounts/personal" }
  })
try {
  copyFileSync("wrangler.jsonc", join(dir, "wrangler.jsonc"))
  assert.equal((await attempt({})).status, "build_verified")
  assert.equal(calls.length, 1)
  assert(calls[0].includes("--dry-run"))
  assert(!existsSync(localFile) && !existsSync(savedConfig) && !existsSync(ownerFile))
  assert.equal(chooseAccount(info), id)
  assert.throws(() => chooseAccount({ ...info, accounts: [{ id }, { id: "b".repeat(32) }] }))
  assert.throws(() => chooseAccount(info, "c".repeat(32)))
  assert.throws(() => publicConfig({ ...config, account_id: id }, name, id))
  assert.throws(() => publicConfig({ ...config, kv_namespaces: [{ id }] }, name, id))
  assert.throws(() => publicConfig(config, "../../bad", id))
  assert.throws(() =>
    publicConfig({ ...config, vars: { ...config.vars, AUTH_MODE: "both" } }, name, id),
  )
  const local = await attempt({ local: true })
  const devKey = readFileSync(localFile, "utf8").trim().split("=")[1]
  assert(/^[a-f\d]{64}$/.test(devKey))
  assert(!JSON.stringify(local).includes(devKey))
  await assert.rejects(attempt({ local: true }), /existing/)
  await assert.rejects(attempt({ deploy: true, name }), /Cannot verify/)
  nameCheck = { ok: true, output: "[]" }
  await assert.rejects(attempt({ deploy: true, name }), /already uses/)
  assert(!existsSync(savedConfig) && !existsSync(ownerFile))
  assert.equal(calls.filter((a) => a.includes("--secrets-file")).length, 0)
  nameCheck = { ok: false, diagnostic: "Worker does not exist [code: 10007]" }
  const result = await attempt({ deploy: true, name })
  assert.equal(result.status, "verified")
  const password = JSON.parse(readFileSync(ownerFile, "utf8")).SECRET
  assert(/^[a-f\d]{64}$/.test(password) && password !== devKey)
  for (const path of [ownerFile, savedConfig, localFile]) {
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600)
  }
  const bound = JSON.parse(readFileSync(savedConfig, "utf8"))
  assert.equal(bound.name, name)
  assert.equal(bound.account_id, id)
  assert(!JSON.stringify([bound, result, calls]).includes(password))
  assert(!JSON.stringify(result).includes(id))
  assert(!JSON.stringify(result).includes("private-build-output"))
  await assert.rejects(attempt({ deploy: true, name }), /already has/)
  assert.equal(calls.filter((a) => a.includes("--secrets-file")).length, 1)

  for (const input of [
    host + "?token=bad",
    host + "/accounts/TEST",
    "https://user:pass@test.sample.workers.dev",
    "http://example.org",
    host + ".other.test",
    host + "/accounts/personal/erase",
  ])
    assert.throws(() => endpoints(input))
  const { dashboard, mcp } = endpoints(host + "/accounts/demo/mcp")
  assert.equal(dashboard, host + "/accounts/demo")
  const probe = async (url, options) => {
    assert.equal(options.method, "GET")
    assert.equal(options.redirect, "manual")
    assert.equal(options.credentials, "omit")
    if (url === host + "/") return Response.redirect(host + "/accounts/personal", 302)
    if (url === dashboard)
      return new Response('<input type="password">', {
        headers: {
          "x-frame-options": "DENY",
          "cache-control": "no-store",
          "content-security-policy": "frame-ancestors 'none'",
        },
      })
    if (url.includes("authorization-server")) return Response.json({ issuer: dashboard })
    if (url.includes("protected-resource"))
      return Response.json({ resource: mcp, authorization_servers: [dashboard] })
    return new Response(null, { status: 401 })
  }
  assert.equal((await verifyDeployment(mcp, probe)).checks, 12)
  assert(!publicError(new SyntaxError("Unexpected token in " + password)).includes(password))
  await assert.rejects(
    verifyDeployment(mcp, (url, options) =>
      url === mcp ? new Response("public") : probe(url, options),
    ),
    /Expected 401/,
  )
  const snippet = readFileSync("docs/cloudflare-mcp.md", "utf8")
    .split("\x60\x60\x60js\n")[1]
    .split("\x60\x60\x60")[0]
  const inspect = (settings) =>
    runInNewContext("(" + snippet + ")", {
      accountId: id,
      cloudflare: {
        request: async ({ method, path }) => {
          assert.equal(method, "GET")
          if (path.endsWith("/settings")) {
            if (settings instanceof Error) throw settings
            return { result: settings }
          }
          if (path.endsWith("/workers/subdomain")) return { result: { subdomain: "sample" } }
          assert(path.endsWith("/whatsapp-mcp/subdomain"))
          return { result: { enabled: true } }
        },
      },
    })()
  assert.equal((await inspect(new Error("HTTP 404, code 10007"))).status, "name_available")
  assert.equal((await inspect(new Error("HTTP 403"))).status, "cannot_check_name")
  assert.equal((await inspect({ bindings: [] })).status, "name_in_use")
  const ready = await inspect({
    bindings: [
      ["SECRET", "secret_text", password],
      ["ACCOUNT", "durable_object_namespace", id],
      ["OAUTH_KV", "kv_namespace", id],
      ["SIGN_IN_LIMIT", "ratelimit"],
      ["AI", "ai"],
      ["AUTH_MODE", "plain_text", "oauth"],
      ["WEBHOOK_TOOLS", "plain_text", "off"],
    ].map(([key, type, text]) => ({ name: key, type, text })),
  })
  assert.equal(ready.status, "bindings_present")
  assert.equal(ready.mcp, "https://whatsapp-mcp.sample.workers.dev/accounts/personal/mcp")
  assert(!JSON.stringify(ready).includes(password) && !JSON.stringify(ready).includes(id))
  console.log(
    "Setup checks passed. No uploads, uncensored build output, owner credentials or real API calls.",
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}
