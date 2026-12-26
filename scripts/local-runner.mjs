// Start isolated local workers. These tests never reuse a linked account or
// the checkout's development secrets. Only simulated devices are exercised.
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join, resolve } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { verifyDeployment } from "./check-deployment.mjs"

const original = Bun.JSONC.parse(await Bun.file("wrangler.jsonc").text())
assert.equal(original.vars.AUTH_MODE, "oauth")
assert.equal(original.vars.WEBHOOK_TOOLS, "off")
mkdirSync(".wrangler", { recursive: true })

async function localPort() {
  const server = createServer()
  await new Promise((ok, fail) => server.on("error", fail).listen(0, "127.0.0.1", ok))
  const { port } = server.address()
  await new Promise((ok) => server.close(ok))
  return String(port)
}

async function run(hooks) {
  const port = await localPort()
  const password = randomBytes(32).toString("hex")
  const path = mkdtempSync(".wrangler/test-")
  const config = {
    ...original,
    name: "whatsapp-mcp",
    main: "../../src/index.ts",
    kv_namespaces: [{ binding: "OAUTH_KV" }],
    vars: { ...original.vars, WEBHOOK_TOOLS: hooks },
  }
  delete config.account_id
  // An AI binding can send requests to a remote model even under --local.
  delete config.ai
  const configPath = join(path, "wrangler.json")
  writeFileSync(configPath, JSON.stringify(config))
  writeFileSync(join(path, ".dev.vars"), "SECRET=" + password + "\n", { mode: 0o600 })
  const url = "http://127.0.0.1:" + port
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" }
  const cli = resolve("node_modules/wrangler/wrangler-dist/cli.js")
  const worker = Bun.spawn(
    [
      "node",
      cli,
      "dev",
      "--local",
      "--log-level",
      "none",
      "--ip",
      "127.0.0.1",
      "--port",
      port,
      "--inspector-port",
      "0",
      "--persist-to",
      resolve(path, "state"),
      "--config",
      configPath,
      "--show-interactive-dev-session=false",
    ],
    {
      env,
      stdout: "ignore",
      stderr: "inherit",
    },
  )
  const test = async (file) => {
    const proc = Bun.spawn(["node", file], {
      env: { ...env, WA_TEST_PORT: port, WA_TEST_PASSWORD: password, WA_TEST_HOOKS: hooks },
      stdout: "inherit",
      stderr: "inherit",
    })
    assert.equal(await proc.exited, 0, file + " failed")
  }
  try {
    for (let i = 0; i < 160; i++) {
      if (worker.exitCode !== null) throw new Error("Local Wrangler stopped before the checks.")
      try {
        const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(800) })
        if (response.status === 302) break
      } catch {
        /* Waiting for local workerd. */
      }
      await pause(120)
    }
    const check = await verifyDeployment(url)
    assert.equal(check.checks, 12)
    console.log("Signed-out deployment checks passed", check.checks)
    await test("scripts/smoke.mjs")
    if (hooks === "off" && process.argv.includes("--ui")) await test("scripts/ui.mjs")
  } finally {
    worker.kill("SIGTERM")
    await worker.exited
    rmSync(path, { recursive: true, force: true })
  }
}

await run("off")
await run("manage")
