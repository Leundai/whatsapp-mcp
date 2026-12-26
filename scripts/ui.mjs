// Local browser checks only. All paired states and reviews are synthetic.
// Use bun run test:ui to run with synthetic state and a temporary password.
import { chromium } from "playwright"
import assert from "node:assert/strict"
import { root, secret } from "./local-test-env.mjs"

const base = root + "/accounts/local-ui"
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? "chrome" })
const now = Date.now()
const rows = Array.from({ length: 10 }, (_, i) => ({
  chat: i === 0 ? "Demo <script>" : "Demo " + (i + 1),
  chat_unread: i % 2,
  at: "2026-12-17 15:30",
  shown_at: new Date(now - i * 60000).toISOString(),
  via: ["preview", "history", "search", "media"][i % 4],
  direction: i % 2 ? "incoming" : "outgoing",
  kind: "text",
  preview:
    i === 0
      ? "<img src=x> Private local preview"
      : i === 1
        ? "X".repeat(220)
        : "Local fixture " + (i + 1),
}))
const fixture = {
  state: "open",
  linked: true,
  diagnostics: {
    state: "open",
    linked: true,
    caught_up: true,
    tools: [],
    last_discovery_at: now - 90000,
    last_tool_success_at: null,
    webhooks: { total: 0, pending: 0, failing: 0, paused: 0 },
    connection: { failures: 0 },
    sends: { attempts_24h: 15, retries_stopped_24h: 7, unknown_24h: 0, in_progress: 0 },
    version: "2.5.0",
  },
  me: null,
  myName: "Demo",
  health: { lastOpen: now },
  archive: { messages: 1200, chats: 100, newestMessageAt: now / 1000, oldestMessageAt: 1731000000 },
}
const totals = {
  tool_calls: 164,
  failed_calls: 0,
  slow_calls: 8,
  send_attempts: 14,
  duplicates_stopped: 7,
  reconnects: 2,
  retries: 1,
  unlinks: 0,
  voice_jobs: 11,
  image_jobs: 2,
  estimated_neurons: 600,
  ai_limited: 0,
}
const daily = Array.from({ length: 30 }, (_, i) => ({
  date: new Date(now - i * 86400000).toISOString().slice(0, 10),
  ...totals,
}))
const additions = {
  version: "2.7.1",
  sync_state: "current",
  last_sync_at: new Date(now - 96000).toISOString(),
  operations: { days: 30, first_recorded_at: new Date(now - 29 * 86400000).toISOString(), totals },
  usage: {
    database_bytes: 8716288,
    runtime: {
      always_on: true,
      projected_gb_seconds: 342835,
      included_gb_seconds: 400000,
      projection_days: 31,
    },
    ai: {
      estimated_neurons: 461,
      local_limit: 9000,
      daily_included: 10000,
      resets_at: new Date(now + 3600000).toISOString(),
      voice_jobs: 11,
      voice_seconds: 593,
      image_jobs: 0,
      unknown_durations: 0,
      limited: 0,
    },
  },
}
const fits = async (page) =>
  assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "Unexpected horizontal scrolling",
  )
try {
  for (const [locale, width] of [
    ["es-MX", 390],
    ["en-US", 1280],
    ["pt-BR", 320],
  ]) {
    const context = await browser.newContext({
      locale,
      viewport: { width, height: 840 },
      reducedMotion: "reduce",
    })
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: root })
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    const errors = []
    const counts = { reviews: 0, hooks: 0, status: 0, checks: 0, daily: 0 }
    let status
    page.on("pageerror", (err) => errors.push(err.message))
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text().slice(0, 120))
    })
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url())
      if (
        url.origin !== root ||
        (route.request().method() !== "GET" && !url.pathname.endsWith("/login"))
      ) {
        errors.push("Unexpected external request or write")
        return route.abort()
      }
      if (url.pathname.endsWith("/status")) {
        counts.status++
        if (status) {
          const response = structuredClone(status)
          if (url.searchParams.get("daily") === "true") {
            counts.daily++
            response.diagnostics.operations.daily = daily
          }
          return route.fulfill({ json: response })
        }
      }
      if (url.pathname.endsWith("/webhooks")) counts.hooks++
      if (url.pathname.endsWith("/send-checks")) {
        counts.checks++
        const offset = Number(url.searchParams.get("offset"))
        return route.fulfill({
          json: {
            checks: rows.slice(offset, offset + 8).map((row, i) => ({
              chat: row.chat,
              at: now - i * 60000,
              send_reference: crypto.randomUUID(),
            })),
            next_offset: offset ? null : 8,
          },
        })
      }
      if (url.pathname.endsWith("/reviews")) {
        counts.reviews++
        const filtered =
          url.searchParams.get("unread") === "true"
            ? rows.filter((row) => row.chat_unread > 0)
            : rows
        const start = Number(url.searchParams.get("offset"))
        return route.fulfill({
          json: {
            time_zone: "UTC",
            messages: filtered.slice(start, start + 8),
            next_offset: start + 8 < filtered.length ? start + 8 : null,
          },
        })
      }
      return route.continue()
    })
    await page.goto(base)
    await page.locator("#secret").fill(secret)
    await page.locator('button[type="submit"]').click()
    await page.locator("#link").waitFor()
    await page.locator("#hook-add").click()
    assert.equal(await page.locator("#hook-events input:checked").count(), 1)
    await page.locator("#hook-cancel").click()
    await fits(page)
    status = structuredClone(fixture)
    await page.reload()
    await page.locator("#connect").waitFor()
    await page.locator("#verify").waitFor()
    await page.locator("#endpoint-copy").click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), base + "/mcp")
    await page.locator("#connect summary").click()
    for (const client of ["codex", "pi"]) {
      await page.locator("#" + client + "-copy").click()
      assert.equal(
        await page.evaluate(() => navigator.clipboard.readText()),
        client + " mcp add whatsapp --url " + base + "/mcp",
      )
      assert(
        (await page.locator("#" + client + "-note").innerText()).includes(
          client + " mcp login whatsapp",
        ),
      )
    }
    await fits(page)
    await page.locator("#connect summary").click()
    assert.equal(counts.reviews, 0)
    assert.equal(counts.hooks, 0)
    assert.equal(counts.checks, 0)
    assert(await page.locator("#checks").isHidden())
    // During rollout an older object can omit both new sections.
    assert(await page.locator("#usage").isHidden())
    assert(await page.locator("#metrics").isHidden())
    Object.assign(status.diagnostics, structuredClone(additions))
    await page.locator("#refresh").click()
    await page.locator("#usage > summary").click()
    assert.match(await page.locator("#budget").innerText(), /5%/)
    assert.equal(await page.locator("#ai-meter").getAttribute("value"), "461")
    assert.equal(await page.locator("#runtime-meter").getAttribute("value"), "342835")
    for (const id of ["ai-meter", "runtime-meter"]) {
      assert.equal(
        await page.locator("#" + id).getAttribute("aria-valuetext"),
        await page.locator("#" + id + "-value").innerText(),
      )
    }
    assert.match(await page.locator("#database").innerText(), /8[.,]72/)
    assert(await page.locator("#budget-note").isHidden())
    assert(await page.locator("#behind").isHidden())
    const synced = await page.locator("#sync-info").innerText()
    assert.match(synced, /\d/)
    await page.locator("#live").waitFor()
    await page.locator("#metrics > summary").click()
    assert.equal(await page.locator("#ops-totals dd").first().innerText(), "164")
    assert.equal(counts.daily, 0)
    await fits(page)
    await page.locator("#diagnostics").screenshot({ path: ".wrangler/usage-" + locale + ".png" })
    await page.locator("#by-day > summary").click()
    await page.locator("#ops-days li").nth(29).waitFor()
    assert.equal(
      await page.locator("#ops-days time").first().getAttribute("datetime"),
      daily[0].date,
    )
    assert.equal(counts.daily, 1)
    const firstDay = page.locator("#ops-days li").first()
    await firstDay.locator("summary").click()
    await firstDay.locator("dd").first().waitFor()
    await Promise.all([
      page.waitForResponse((response) => response.url().endsWith("/status?daily=true")),
      page.locator("#refresh").click(),
    ])
    assert(await firstDay.locator("dd").first().isVisible())
    await fits(page)
    await page.locator("#by-day > summary").click()
    await page.waitForFunction(() => !document.getElementById("ops-days").childElementCount)
    await page.locator("#metrics > summary").click()
    status.diagnostics.sync_state = "syncing"
    status.diagnostics.caught_up = false
    Object.assign(status.diagnostics.usage.ai, {
      estimated_neurons: 9000,
      limited: 2,
      unknown_durations: 1,
    })
    await page.locator("#refresh").click()
    await page.locator("#behind").waitFor()
    await page.locator("#budget-note").waitFor()
    assert.match(await page.locator("#budget").innerText(), /100%/)
    assert.equal(await page.locator("#sync-info").innerText(), synced)
    assert(await page.locator("#live").isHidden())
    await fits(page)
    await page.locator("#diagnostics").screenshot({ path: ".wrangler/limited-" + locale + ".png" })
    status.diagnostics.caught_up = true
    Object.assign(status.diagnostics, structuredClone(additions))
    await page.locator("#usage > summary").click()
    status.diagnostics.sends.unknown_24h = 10
    status.diagnostics.tools = [
      ...["ready", "original", "no_speech", "pending", "unavailable"].map((audio_status, i) => ({
        tool: i === 1 ? "get_attachment" : "view_media",
        ok: true,
        at: now - 6000 * (i + 1),
        ms: 625,
        reference: "abcde12f-00" + i,
        audio_status,
      })),
      { tool: "get_inbox_brief", ok: true, at: now - 40000, ms: 102, reference: "abcdefab-123" },
    ]
    status.diagnostics.last_tool_success_at = now - 6000
    await page.locator("#refresh").click()
    await page.locator("#verify").waitFor({ state: "hidden" })
    assert.equal(counts.checks, 0)
    await page.locator("#checks summary").click()
    await page.locator("#check-rows li").nth(7).waitFor()
    assert.equal(await page.locator("#check-rows script").count(), 0)
    assert((await page.locator("#check-rows").innerText()).includes("Demo <script>"))
    await page.locator("#check-rows button").first().click()
    await page.waitForFunction(async () =>
      (await navigator.clipboard.readText()).includes("get_send_status"),
    )
    const check = await page.evaluate(() => navigator.clipboard.readText())
    assert.match(check, /send_reference [0-9a-f-]{36}/)
    assert(!check.includes("Demo"))
    await fits(page)
    await page.locator("#check-next").click()
    await page.getByText("Demo 10", { exact: true }).waitFor()
    assert(await page.locator("#check-next").isDisabled())
    await page.locator("#check-prev").click()
    await page.locator("#check-rows li").nth(7).waitFor()
    await page.screenshot({ path: ".wrangler/checks-" + locale + ".png", fullPage: true })
    await page.locator("#checks summary").click()
    await page.waitForFunction(() => !document.getElementById("check-rows").childElementCount)
    await page.locator("#reviews summary").click()
    await page.locator(".review-item").nth(7).waitFor()
    assert.equal(await page.locator("#review-rows img, #review-rows script").count(), 0)
    assert((await page.locator("#review-rows").innerText()).includes("<img src=x>"))
    await fits(page)
    await page.locator("#review-next").click()
    await page.getByText("Local fixture 10", { exact: true }).waitFor()
    assert.equal(await page.locator(".review-item").count(), 2)
    assert(await page.locator("#review-next").isDisabled())
    await page.locator("#review-prev").click()
    await page.locator(".review-item").nth(7).waitFor()
    await page.locator("#review-unread").check()
    await page.locator("#review-pager").waitFor({ state: "hidden" })
    await page.locator(".review-item").nth(4).waitFor()
    assert.equal(await page.locator(".review-item").count(), 5)
    await page.locator("#report summary").click()
    const labels = {
      "es-MX": [
        "Transcripción lista",
        "Solo audio original",
        "No se detectó voz",
        "Transcribiendo",
        "Transcripción no disponible",
      ],
      "en-US": [
        "Transcript ready",
        "Original audio only",
        "No speech detected",
        "Transcribing",
        "Transcript unavailable",
      ],
      "pt-BR": [
        "Transcrição pronta",
        "Só áudio original",
        "Nenhuma fala detectada",
        "Transcrevendo",
        "Transcrição indisponível",
      ],
    }[locale]
    assert((await page.locator("#agent-value").innerText()).includes(labels[0]))
    assert.deepEqual(
      (await page.locator("#activity li span:first-of-type").allTextContents()).slice(0, 5),
      labels,
    )
    await fits(page)
    await page.locator("#report").screenshot({ path: ".wrangler/audio-status-" + locale + ".png" })
    await page.locator("#report-copy").click()
    await page.waitForFunction(async () =>
      (await navigator.clipboard.readText()).includes("get_inbox_brief"),
    )
    const report = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))
    assert.equal(report.tools.length, 6)
    assert.equal(report.tools[0].audio_status, "ready")
    assert.equal(report.operations.totals.tool_calls, 164)
    assert(!("daily" in report.operations))
    assert.equal(report.usage.ai.estimated_neurons, 461)
    assert.equal(report.last_sync_at, additions.last_sync_at)
    assert(await page.locator("#behind").isHidden())
    assert(await page.locator("#budget-note").isHidden())
    assert.equal(report.sends.retries_stopped_24h, 7)
    assert.equal(report.sends.unknown_24h, 10)
    assert(!JSON.stringify(report).includes("send_reference"))
    assert(!JSON.stringify(report).match(/Demo|fixture|preview|@lid|private/i))
    await page.locator("#reviews summary").click()
    await page.waitForFunction(() => !document.getElementById("review-rows").childElementCount)
    status.diagnostics.sends.unknown_24h = 0
    await page.locator("#refresh").click()
    await page.locator("#checks").waitFor({ state: "hidden" })
    assert.equal(await page.locator(".prompt button").count(), 5)
    for (const [i, term] of [
      [0, "WhatsApp"],
      [1, "get_follow_ups"],
      [2, "get_assistant_reviews"],
      [4, "get_diagnostics"],
    ]) {
      await page.locator(".prompt button").nth(i).click()
      await page.waitForFunction(
        (phrase) => navigator.clipboard.readText().then((text) => text.includes(phrase)),
        term,
      )
    }
    await fits(page)
    await page.screenshot({ path: ".wrangler/roundtrip-" + locale + ".png", fullPage: true })
    assert.deepEqual(errors, [])
    console.log("Local dashboard", locale, width, counts)
    await context.close()
  }
} finally {
  await browser.close()
}
