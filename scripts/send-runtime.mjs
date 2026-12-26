// Exercise the real Durable Object storage gates and simulate a crash after handoff.
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { build } from "esbuild"
import { Miniflare, Log, LogLevel } from "miniflare"
const { outputFiles } = await build({
  entryPoints: ["test/fixtures/send-worker.mjs"],
  format: "esm",
  bundle: true,
  write: false,
  platform: "browser",
  external: ["cloudflare:workers"],
})
const dir = await mkdtemp(join(tmpdir(), "whatsapp-mcp-delivery-"))
const calls = []
async function handoff(req) {
  assert.equal(req.url, "https://fake.invalid/handoff")
  const id = await req.text()
  assert.match(id, /^3EB0[0-9A-F]{18}$/)
  calls.push(id)
  await pause(80)
  return new Response("mock")
}
function boot() {
  return new Miniflare({
    cf: false,
    host: "127.0.0.1",
    port: 0,
    enableDevRegistry: false,
    telemetry: { enabled: false },
    log: new Log(LogLevel.NONE),
    resourcePersistencePath: dir,
    workers: [
      {
        config: {
          name: "local-test",
          compatibilityDate: "2026-10-08",
          manifest: {
            mainModule: "probe.mjs",
            modules: { "probe.mjs": { type: "esm", contents: outputFiles[0].text } },
          },
          env: { TEST: { type: "durable-object", worker: "local-test", exportName: "Probe" } },
          exports: { Probe: { type: "durable-object", storage: "sqlite" } },
        },
        dev: { outboundService: { type: "fetcher", handler: handoff } },
      },
    ],
  })
}
let mf
async function send(text, key, mode = "send") {
  const r = await mf.dispatchFetch("http://local.invalid/", {
    method: "POST",
    body: JSON.stringify({ text, key, mode }),
  })
  const value = await r.text()
  if (r.status !== 200) throw new Error("runtime " + r.status + " " + value.slice(0, 300))
  return JSON.parse(value)
}
try {
  mf = boot()
  await mf.ready
  const first = await Promise.all(
    Array.from({ length: 100 }, (_, i) => send("fixture", i % 2 ? "k" + i : undefined)),
  )
  assert.equal(calls.length, 1, JSON.stringify(first.slice(0, 3)))
  assert.equal(first.filter((r) => r.deduplicated === true).length, 99)
  assert(first.every((r) => r.id === calls[0]))
  console.log("workerd 100 independent Worker requests reached one mock HTTP handoff")
  assert.equal((await send("changed", "k1")).code, "idempotency_conflict")
  assert.equal((await send("uncertain", "key-lost", "lost")).code, "send_unknown")
  const stopped = await send("interrupted", "key-abort", "abort")
  assert.equal(stopped.error, "stopped")
  assert.equal(calls.length, 3)
  await mf.dispose()
  mf = boot()
  await mf.ready
  assert.equal((await send("fixture", "k99")).id, calls[0])
  assert.equal((await send("fixture")).id, calls[0])
  for (const [message, key] of [
    ["uncertain", "key-lost"],
    ["interrupted", "key-abort"],
  ]) {
    assert.equal((await send("", key, "status")).status, "unknown")
    for (const retry of [key, key + "-new", undefined])
      assert.equal((await send(message, retry)).code, "send_unknown")
  }
  assert.equal(calls.length, 3)
  const counters = await send("", "", "summary")
  assert.equal(counters.attempts_24h, 3)
  assert.equal(counters.unknown_24h, 2)
  assert.equal(counters.retries_stopped_24h, 107)
  const daily = await send("", "", "daily")
  assert.equal(daily.totals.send_attempts, 3)
  assert.equal(daily.totals.duplicates_stopped, 107)
  assert(daily.daily.length >= 1)
  assert(!JSON.stringify(daily).match(/fixture|key-lost|key-abort|@lid|3EB0/))
  console.log(
    "workerd process restart and object eviction passed. No duplicate handoffs.",
    counters,
  )
} finally {
  await mf?.dispose()
  await rm(dir, { recursive: true, force: true })
}
