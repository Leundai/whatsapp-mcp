// The script avoids backticks and `${` so it can live inside a template.
import type { AuthMode } from "./auth/config"
import { page } from "./page"
import { type Lang, TEXT } from "./text"

export const SCRIPT = String.raw`
const GLYPHS = {
  done: '<svg class="glyph check" viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M10 25l9 9 19-20" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  alert: '<svg class="glyph" viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M24 12v15" stroke="currentColor" stroke-width="5" stroke-linecap="round"/><circle cx="24" cy="36" r="3.2" fill="currentColor"/></svg>',
  idle: '<svg class="glyph" viewBox="0 0 48 48" fill="none" aria-hidden="true"><rect x="14" y="6" width="20" height="36" rx="4" stroke="currentColor" stroke-width="3.5"/><path d="M21 35h6" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/></svg>',
  spin: '<div class="spinner" role="presentation"></div>',
  ring: '<div class="ring"><svg viewBox="0 0 48 48" aria-hidden="true"><circle class="track" cx="24" cy="24" r="20"/><circle class="bar" cx="24" cy="24" r="20"/></svg><div><div class="ring-value"></div><div class="ring-label"></div></div></div>',
}

const lang = document.documentElement.lang
const t = JSON.parse(document.getElementById("text").textContent)
const account = document.body.dataset.account
const mode = document.body.dataset.mode
const base = location.pathname.endsWith("/") ? location.pathname.slice(0, -1) : location.pathname
const number = new Intl.NumberFormat(lang)
const day = new Intl.DateTimeFormat(lang, { dateStyle: "long" })
const relative = new Intl.RelativeTimeFormat(lang, { numeric: "auto" })
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches
const shownCounts = {}
let lastTotal = null
const $ = (id) => document.getElementById(id)
let timer = null
let statusRequest = 0
let failures = 0
let lastQr = null
let busy = false


function fill(template, values) {
  return template.replace(/\{(\w+)\}/g, (_, name) => values[name])
}

async function call(path, method) {
  const response = await fetch(base + "/" + path, { method: method || "GET" })
  // The session ran out: reloading shows the sign-in form.
  if (response.status === 401) {
    location.reload()
    throw new Error("unauthorized")
  }
  const body = await response.json()
  if (!response.ok) throw new Error(body.error || response.statusText)
  return body
}

// Numbers climb from the value shown last time, so new batches are visible.
function countUp(root) {
  root.querySelectorAll("[data-count]").forEach((element) => {
    const key = element.dataset.count
    const to = Number(element.dataset.value)
    const from = shownCounts[key] ?? to
    shownCounts[key] = to
    element.textContent = number.format(from)
    if (calm || from === to) return
    const start = performance.now()
    const step = (now) => {
      const k = Math.min(1, (now - start) / 900)
      element.textContent = number.format(Math.round(from + (to - from) * (1 - (1 - k) ** 3)))
      if (k < 1) requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  })
}

function counter(key, value) {
  return '<span data-count="' + key + '" data-value="' + value + '"></span>'
}

function ago(seconds) {
  const diff = Math.min(0, Math.round(seconds - Date.now() / 1000))
  for (const [unit, size] of [["day", 86400], ["hour", 3600], ["minute", 60]]) {
    if (-diff >= size) return relative.format(Math.round(diff / size), unit)
  }
  return relative.format(diff, "second")
}

function bump(total) {
  if (lastTotal !== null && total > lastTotal) {
    const element = $("bump")
    element.textContent = fill(t.fresh, { count: number.format(total - lastTotal) })
    // Reading the layout in between restarts the animation.
    element.classList.remove("pop")
    void element.offsetWidth
    element.classList.add("pop")
  }
  lastTotal = total
}

function showRing(progress) {
  const ring = $("visual").querySelector(".ring")
  const known = typeof progress === "number"
  ring.toggleAttribute("data-indeterminate", !known)
  ring.style.setProperty("--progress", known ? progress / 100 : 0)
  ring.querySelector(".ring-value").textContent = known ? progress + "%" : ""
  ring.querySelector(".ring-label").textContent = known ? t.history : ""
}

function show(view) {
  $("title").textContent = view.title
  $("lead").innerHTML = view.lead
  countUp($("lead"))
  $("live").hidden = !view.live
  if (view.live) $("live-text").textContent = t.live + " · " + fill(t.lastMessage, { ago: ago(view.live) })
  $("who").hidden = !view.who
  $("who").textContent = view.who || ""
  $("steps").hidden = !view.steps
  $("note").hidden = !view.steps
  $("detail").hidden = !view.detail
  $("detail").textContent = view.detail ? t.lastError + view.detail : ""
  $("connect").hidden = !view.connect
  $("settings").hidden = !(view.connect || view.erase)
  $("unlink").hidden = !view.connect
  document.body.dataset.paired = view.connect ? "yes" : "no"
  $("link").hidden = !view.link
  $("erase").hidden = !view.erase

  const finder = $("viewfinder")
  finder.dataset.mode = view.mode
  const visual = $("visual")
  if (view.qr) {
    if (view.qr !== lastQr) {
      visual.innerHTML = '<div class="qr fresh">' + view.qr + "</div>"
      lastQr = view.qr
    }
  } else {
    lastQr = null
    const glyph = GLYPHS[view.glyph]
    if (visual.dataset.glyph !== view.glyph) {
      visual.innerHTML = glyph
      visual.dataset.glyph = view.glyph
    }
  }
  if (view.qr) visual.dataset.glyph = ""
  if (view.glyph === "ring") showRing(view.progress)
}

function escapeHtml(text) {
  const span = document.createElement("span")
  span.textContent = text
  return span.innerHTML
}

function viewFor(status) {
  // Unlinked, the page offers to link again, and to erase an archive that is left.
  const relink = { link: true, erase: Boolean(status.owner) }
  switch (status.state) {
    // Asleep is linked too, between visits to WhatsApp.
    case "asleep":
    case "open": {
      const archive = status.archive
      // An account object still on older code sends no history; treat it as not syncing.
      const history = status.history || { active: false, progress: null }
      const syncing = history.active || archive.messages === 0 || (status.state === "open" && status.diagnostics?.caught_up === false)
      const counts = { messages: counter("messages", archive.messages), chats: counter("chats", archive.chats) }
      let lead
      if (archive.messages === 0) lead = escapeHtml(t.syncStart)
      else if (syncing) lead = fill(t.syncing, counts)
      else lead = fill(t.archived, { ...counts, date: day.format(new Date(archive.oldestMessageAt * 1000)) })
      const phone = status.me ? phoneOf(status.me) : null
      return {
        title: fill(t.linked, { name: status.myName || phone || account }),
        who: status.myName ? phone : null,
        lead,
        mode: syncing ? "sync" : "done",
        glyph: syncing ? "ring" : "done",
        progress: history.progress,
        live: syncing || status.state === "asleep" ? null : archive.newestMessageAt,
        connect: true,
      }
    }
    case "pairing":
      return { title: t.pairing[0], lead: escapeHtml(t.pairing[1]), mode: "qr", qr: status.qrSvg, steps: true }
    case "connecting":
      return { title: t.connecting[0], lead: escapeHtml(t.connecting[1]), mode: "wait", glyph: "spin" }
    case "closed":
      return {
        title: t.reconnecting[0],
        lead: escapeHtml(t.reconnecting[1]),
        mode: "wait",
        glyph: "spin",
        detail: status.health?.reason ? String(status.health.reason) : null,
      }
    case "logged_out":
      if (status.refused && status.owner) {
        const numbers = { tried: phoneOf(status.refused), owner: phoneOf(status.owner) }
        return { title: t.refused[0], lead: escapeHtml(fill(t.refused[1], numbers)), mode: "alert", glyph: "alert", ...relink }
      }
      if (status.lastError || status.owner) {
        return { title: t.unlinked[0], lead: escapeHtml(t.unlinked[1]), mode: "alert", glyph: "alert", ...relink }
      }
      return { title: t.notLinked[0], lead: escapeHtml(t.notLinked[1]), mode: "idle", glyph: "idle", ...relink }
    default:
      return { title: t.notLinked[0], lead: escapeHtml(t.notLinked[1]), mode: "idle", glyph: "idle", ...relink }
  }
}

function phoneOf(jid) {
  return "+" + jid.split("@")[0]
}

const ux = t.experience
let report = ""
const metrics = [
  ["tool_calls", ux.calls], ["failed_calls", ux.errors], ["slow_calls", ux.slow],
  ["send_attempts", ux.attempts], ["duplicates_stopped", ux.duplicates], ["reconnects", ux.reopens],
  ["retries", ux.retryEvents], ["unlinks", ux.unlinks],
  ["voice_jobs", ux.voiceJobs], ["image_jobs", ux.imageJobs],
  ["estimated_neurons", ux.estimated], ["ai_limited", ux.limitedJobs],
]
function counts(row) {
  const group = element("dl","ops-counts")
  for (const [key, label] of metrics) {
    const cell=element("div")
    cell.append(element("dt","",label),element("dd",key==="failed_calls" && row[key] ? "failure":"",number.format(row[key])))
    group.append(cell)
  }
  return group
}

function activity(data) {
  const ops = data.operations
  $("metrics").hidden=!ops
  if (!ops) return
  $("ops-totals").replaceChildren(counts(ops.totals))
  $("ops-since").textContent=ops.first_recorded_at
    ? fill(ux.tracked,{date:new Date(ops.first_recorded_at).toLocaleString(lang)})
    : ux.noData
  $("by-day").hidden=!ops.first_recorded_at
  if ($("by-day").open && ops.daily) {
    const list=$("ops-days")
    // Keep the selected dates and keyboard focus when the status refreshes.
    const existing=new Map([...list.children].map(item=>[item.dataset.date,item]))
    for (const [index,row] of ops.daily.entries()) {
      let item=existing.get(row.date)
      if (!item) {
        item=element("li")
        item.dataset.date=row.date
        const detail=element("details")
        const summary=element("summary")
        const date=element("time","",new Date(row.date+"T00:00:00Z").toLocaleDateString(lang,{dateStyle:"medium",timeZone:"UTC"})+" UTC")
        date.dateTime=row.date
        summary.append(date,element("span"))
        detail.append(summary,counts(row))
        item.append(detail)
        list.insertBefore(item,list.children[index] || null)
      } else {
        item.querySelector("dl").replaceWith(counts(row))
        existing.delete(row.date)
      }
      item.querySelector("span").textContent=ux.calls+" · "+number.format(row.tool_calls)
    }
    for (const item of existing.values()) item.remove()
    $("ops-loading").hidden=true
  }
}

function meter(id,value,limit,template) {
  const bar=$(id)
  bar.max=limit
  bar.value=Math.min(value,limit)
  const label=fill(template,{used:number.format(value),limit:number.format(limit)})
  $(id+"-value").textContent=label
  bar.setAttribute("aria-valuetext",label)
}

function usage(data) {
  const stats=data.usage
  $("usage").hidden=!stats
  if(!stats)return
  const {ai,runtime}=stats
  const high=ai.estimated_neurons>=ai.local_limit*.8
  const percent=Math.floor(ai.estimated_neurons/ai.local_limit*100)
  $("budget").textContent=fill(ux.budget,{percent:ai.estimated_neurons>0 && percent===0 ? "<1" : number.format(percent)})
  $("usage").dataset.high=String(high || ai.limited>0)
  $("budget-note").hidden=!high && !ai.limited
  $("budget-note").textContent=ai.limited ? fill(ux.limited,{count:number.format(ai.limited)}) : ux.near
  meter("ai-meter",ai.estimated_neurons,ai.local_limit,ux.units)
  $("media-today").textContent=fill(ux.mediaToday,{voice:number.format(ai.voice_jobs),seconds:number.format(ai.voice_seconds),images:number.format(ai.image_jobs)})+
    (ai.unknown_durations ? " · "+fill(ux.unknownDuration,{count:number.format(ai.unknown_durations)}):"")
  $("allowance").textContent=fill(ux.remaining,{time:new Date(ai.resets_at).toLocaleString(lang),limit:number.format(ai.daily_included)})
  $("runtime-group").hidden=!runtime.always_on
  if(runtime.always_on){
    $("runtime-label").textContent=fill(ux.runtime,{days:runtime.projection_days})
    meter("runtime-meter",runtime.projected_gb_seconds,runtime.included_gb_seconds,ux.runtimeValue)
  }
  $("database").hidden=stats.database_bytes==null
  $("database").textContent=fill(ux.storage,{mb:number.format(Math.ceil(stats.database_bytes/10000)/100)})
}

function toolOutcome(row) {
  return ux.audioStatus[row.audio_status] || (row.ok ? ux.ok : ux.failed)
}

function diagnostics(status) {
  const data = status.diagnostics
  $("diagnostics").hidden = !data
  if (!data) return
  const {tools, webhooks, connection, sends} = data
  const recent = tools[0]
  const label = status.state === "open" ? data.caught_up ? ux.current : ux.syncing : data.sync_state === "standby" ? ux.standby : status.linked ? ux.retry : ux.unlinked
  $("sync-value").textContent = label
  $("sync-value").className=data.caught_up ? "success" : "waiting"
  $("sync-info").hidden=!status.linked && !data.last_sync_at
  $("sync-info").textContent=data.last_sync_at ? fill(ux.syncAt,{time:new Date(data.last_sync_at).toLocaleString(lang)}) : ux.waitingSync
  $("behind").hidden=data.caught_up || !(status.linked || status.owner)
  activity(data)
  usage(data)
  $("agent-value").textContent = recent ? toolOutcome(recent) + " · " + ago(recent.at/1000)
    : data.last_discovery_at ? ux.listed + " · " + ago(data.last_discovery_at/1000) : ux.noRequests
  $("verify").hidden = !status.linked || Boolean(data.last_tool_success_at || recent?.ok)
  $("send-stats").hidden = !sends
  $("send-stats").textContent=sends ? fill(ux.sentStats,{attempts:sends.attempts_24h,retries:sends.retries_stopped_24h}) : ""
  $("checks").hidden = !sends?.unknown_24h
  if (sends?.unknown_24h) {
    $("checks-title").textContent=fill(ux.needsCheck,{count:sends.unknown_24h})
    if ($("checks").open) checkPages.reload()
  } else checkPages.close()
  $("hooks-value").textContent = webhooks.total ? webhooks.pending + " " + ux.pending + " · " + webhooks.failing + " " + ux.failing : ux.off
  $("activity").replaceChildren(...tools.map(row=>{
    const li=element("li", "activity-item")
    const state = !row.ok ? "failure" : ["unavailable","pending","no_speech"].includes(row.audio_status) ? "waiting" : "success"
    li.append(element("code","",row.tool),element("span",state,toolOutcome(row)),
      element("span","",row.ms+" ms"),element("time","",new Date(row.at).toLocaleTimeString(lang)),element("code","",row.reference))
    return li
  }))
  $("diagnostic-info").textContent = "MCP " + data.version + " · " + ux.retries + " " + connection.failures +
    (data.last_discovery_at ? " · " + ux.discovery + " " + new Date(data.last_discovery_at).toLocaleString(lang) : "") +
    (data.last_tool_success_at ? " · " + ux.lastSuccess + " " + new Date(data.last_tool_success_at).toLocaleString(lang) : "") +
    (connection.lastDrop ? " · " + ux.drop + " " + new Date(connection.lastDrop).toLocaleString(lang) + " (" + connection.reason + ")" : "")
  report=JSON.stringify({version:data.version,checked_at:new Date().toISOString(),state:data.state,
    linked:data.linked,caught_up:data.caught_up,pending_delivered_at:data.pending_delivered_at,
    sync_state:data.sync_state,last_sync_at:data.last_sync_at,usage:data.usage,
    operations:data.operations ? {...data.operations,daily:undefined}:undefined,
    last_discovery_at:data.last_discovery_at,last_tool_success_at:data.last_tool_success_at,connection,webhooks,sends,tools},null,2)
}

// Names and previews are fetched only when the owner opens the history. Never
// put these in a status response, the clipboard report, or the browser URL.
const reviewDate = new Intl.DateTimeFormat(lang,{dateStyle:"medium",timeStyle:"short"})
function reviewItem(row) {
  const item=element("li","review-item")
  const header=element("div","review-meta")
  const label=row.chat_unread>0 ? fill(ux.unread,{count:row.chat_unread}) : ux.read
  header.append(element("strong","",row.chat),element("span",row.chat_unread>0?"success":"",label))
  const via=({preview:ux.preview,history:ux.history,search:ux.search,media:ux.media})[row.via]
  const shown=fill(ux.shown,{when:reviewDate.format(new Date(row.shown_at))})
  const direction=row.direction==="outgoing"?ux.outgoing:ux.incoming
  const when=fill(ux.sent,{when:row.at})
  item.append(header,element("p","review-preview",row.preview || "["+row.kind+"]"),
    element("p","review-time",direction+" · "+when+" · "+via+" · "+shown))
  return item
}
function checkItem(row) {
  const item=element("li","review-item")
  const header=element("div","review-meta")
  header.append(element("strong","",row.chat),element("time","review-time",reviewDate.format(new Date(row.at))))
  const actions=element("div","review-meta")
  const copy=element("button","secondary",ux.checkCode)
  copy.type="button"
  copy.setAttribute("aria-label",ux.checkCode+" · "+row.chat)
  const notice=element("span","feedback")
  notice.setAttribute("role","status")
  copy.onclick=()=>copyReport(fill(ux.checkPrompt,{ref:row.send_reference}),notice)
  actions.append(copy, element("code","review-time","#"+row.send_reference.slice(0,8)))
  item.append(header,actions,notice)
  return item
}
function privatePages(prefix, path, field, render) {
  const section=$(prefix+"s")
  const part=name=>$(prefix+"-"+name)
  let request = 0, offset = 0, nextOffset = null
  function close() {
    ++request
    section.open=false
    part("rows").replaceChildren()
    part("result").textContent=""
    part("pager").hidden=true
  }
  async function load(start) {
    if(document.hidden || !section.open || section.hidden) return
    const id=++request
    part("result").textContent=t.loading[0]
    part("rows").replaceChildren()
    part("pager").hidden=true
    try {
      const data=await call(path(start))
      if (id!==request || !section.open || document.hidden) return
      const rows=data[field]
      if (!rows.length && start>0) {load(0);return}
      offset=start
      nextOffset=data.next_offset
      part("rows").replaceChildren(...rows.map(render))
      part("result").textContent=rows.length
        ? fill(ux.range,{first:offset+1,last:offset+rows.length})+(data.time_zone ? " · "+data.time_zone : "")
        : ux.empty
      part("pager").hidden=offset===0 && nextOffset===null
      part("prev").disabled=offset===0
      part("next").disabled=nextOffset===null
    } catch {
      if(id===request) part("result").textContent=ux.unavailable
    }
  }
  section.addEventListener("toggle",()=>{
    if(section.open) load(0)
    else close()
  })
  part("prev").onclick=()=>load(Math.max(0,offset-8))
  part("next").onclick=()=>{if(nextOffset!==null) load(nextOffset)}
  return {close, first:()=>load(0),reload:()=>load(offset)}
}
const reviewPages=privatePages("review",offset=>"reviews?offset="+offset+"&unread="+$("review-unread").checked,"messages",reviewItem)
const checkPages=privatePages("check",offset=>"send-checks?offset="+offset,"checks",checkItem)
$("review-unread").onchange=reviewPages.first
$("review-refresh").onclick=reviewPages.first
async function copyReport(value,output) {
  try {
    await navigator.clipboard.writeText(value)
    output.textContent=t.copied
    setTimeout(()=>{output.textContent=""},1800)
  } catch {
    output.textContent=value
  }
}
$("report-copy").onclick=()=>copyReport(report,$("report-feedback"))
ux.prompts.forEach(([name,text])=>{
  const item=element("div","prompt")
  const button=element("button","secondary",t.copy)
  button.type="button"
  button.setAttribute("aria-label",t.copy+" · "+name)
  const notice=element("span","feedback")
  notice.setAttribute("role","status")
  button.onclick=()=>copyReport(text,notice)
  const body=element("div")
  body.append(element("strong","",name),element("p","",text),notice)
  item.append(body,button)
  $("prompts").append(item)
})

function schedule(ms) {
  clearTimeout(timer)
  if (!document.hidden) timer = setTimeout(refresh, ms)
}

async function refresh() {
  const request = ++statusRequest
  clearTimeout(timer)
  try {
    const status = await call($("by-day").open ? "status?daily=true" : "status")
    if (request !== statusRequest || document.hidden) return
    failures = 0
    const view = viewFor(status)
    diagnostics(status)
    const health = status.health || {}
    const details = []
    if (status.state === "asleep") details.push(t.asleep)
    if (health.lastOpen) details.push(t.lastOpen + " " + new Date(health.lastOpen).toLocaleString(lang))
    if (health.retryAt > Date.now()) details.push(t.retry + " " + new Date(health.retryAt).toLocaleTimeString(lang))
    $("health").textContent = details.join(" · ")
    $("health").hidden = !details.length
    if (!busy) show(view)
    if (status.state === "open" && view.live) bump(status.archive.messages)
    else lastTotal = null
    // The dashboard already knows when there are no subscriptions.
    if(status.diagnostics?.webhooks.total === 0) {
      clearTimeout(hooksTimer)
      $("hooks").hidden=false
      $("hooks-list").replaceChildren()
      $("hooks-empty").hidden=false
    } else if ($("hooks").hidden || !$("hooks-empty").hidden) refreshHooks()
    const fast = ["connecting","pairing","closed"].includes(status.state) || status.history?.active
    schedule(fast ? 2000 : status.state==="open" && !status.diagnostics?.caught_up ? 5000 : 30000)
  } catch (error) {
    if (error.message === "unauthorized" || request !== statusRequest || document.hidden) return
    $("diagnostics").hidden = true
    reviewPages.close()
    checkPages.close()
    show({ title: t.offline[0], lead: escapeHtml(t.offline[1]), mode: "alert", glyph: "alert", detail: error.message })
    schedule(Math.min(30000,5000 * 2 ** Math.min(failures++,3)))
  }
}
$("refresh").onclick=()=>refresh()
$("metrics").addEventListener("toggle",()=>{
  if (!$("metrics").open) $("by-day").open=false
})
$("by-day").addEventListener("toggle",()=>{
  $("ops-days").replaceChildren()
  $("ops-loading").hidden=false
  if ($("by-day").open && !document.hidden) refresh()
})

async function act(button, path, pendingLabel) {
  const label = button.textContent
  busy = true
  button.disabled = true
  button.textContent = pendingLabel
  try {
    await call(path, "POST")
  } catch (error) {
    $("detail").hidden = false
    $("detail").textContent = t.lastError + error.message
  } finally {
    busy = false
    button.disabled = false
    button.textContent = label
    refresh()
  }
}

const ICONS = {
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
}

// Shell syntax colors, as in docs/use-cases.svg: program, flags, strings, the rest.
function highlight(command) {
  return (command.match(/"[^"]*"|\s+|[^\s"]+/g) || []).map((token, index) => {
    if (/^\s+$/.test(token)) return document.createTextNode(token)
    const span = document.createElement("span")
    if (index === 0) span.className = "tok-bin"
    else if (token.startsWith("--")) span.className = "tok-flag"
    else if (token.startsWith('"')) span.className = "tok-str"
    else if (token.startsWith("http")) span.className = "tok-url"
    span.textContent = token
    return span
  })
}

// Fills one labelled, copyable field: a value, an icon button and an optional note.
// Plain values (the endpoint, a secret) are not highlighted as shell.
function field(id, label, value, note, plain) {
  $(id + "-label").textContent = label
  $(id).replaceChildren(...(id === "endpoint" || plain ? [value] : highlight(value)))
  const button = $(id + "-copy")
  const status = $(id + "-status")
  button.innerHTML = ICONS.copy
  button.setAttribute("aria-label", t.copy + ": " + label)
  button.onclick = async () => {
    await navigator.clipboard.writeText(value)
    button.innerHTML = ICONS.check
    button.dataset.copied = ""
    status.textContent = t.copied
    setTimeout(() => {
      button.innerHTML = ICONS.copy
      delete button.dataset.copied
      status.textContent = ""
    }, 1600)
  }
  if (note) {
    $(id + "-note").innerHTML = note
    $(id + "-note").hidden = false
  }
}

const endpoint = location.origin + base + "/mcp"
const bearer = mode === "api_key"
field("endpoint", t.endpoint, endpoint)
field("claude", t.claude, "claude mcp add --transport http whatsapp " + endpoint +
  (bearer ? ' --header "Authorization: Bearer <SECRET>"' : ""))
field("codex", "Codex", "codex mcp add whatsapp --url " + endpoint +
  (bearer ? " --bearer-token-env-var WHATSAPP_MCP_SECRET" : ""), t.cliNote[mode].replace("{client}", "codex"))
field("pi", t.pi, "pi mcp add whatsapp --url " + endpoint +
  (bearer ? " --bearer-token-env-var WHATSAPP_MCP_SECRET" : ""), t.cliNote[mode].replace("{client}", "pi"))
$("connect-title").textContent = t.connect[mode][0]
$("connect-lead").textContent = t.connect[mode][1]
$("note").textContent = t.phoneNote
t.steps.forEach((step) => {
  const item = document.createElement("li")
  item.textContent = step
  $("steps").append(item)
})

$("link").textContent = t.link
$("link").addEventListener("click", () => act($("link"), "start", t.linking))
$("unlink").textContent = t.unlink
$("unlink").addEventListener("click", () => {
  if (confirm(t.confirmUnlink)) act($("unlink"), "logout", t.unlinking)
})
$("erase").textContent = t.erase
$("erase").addEventListener("click", () => {
  if (confirm(t.confirmErase)) act($("erase"), "erase", t.erasing)
})
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    refresh()
    if (!$("hooks-empty").hidden || $("hooks").hidden) return
    refreshHooks()
  } else {
    ++statusRequest
    clearTimeout(timer)
    clearTimeout(hooksTimer)
    reviewPages.close()
    checkPages.close()
  }
})

// Webhooks: refresh details only while subscriptions exist and the page is visible.
const w = t.webhooks
const EVENT_NAMES = Object.keys(w.eventNames)
let hooksTimer = null
const testResults = {}

async function send(path, method, body) {
  const response = await fetch(base + "/" + path, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  if (response.status === 401) {
    location.reload()
    throw new Error("unauthorized")
  }
  const data = response.status === 204 ? {} : await response.json()
  if (!response.ok) throw new Error(data.error || response.statusText)
  return data
}

function element(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function hookMeta(hook) {
  const events = hook.events.includes("*")
    ? w.allEvents
    : hook.events.map((name) => w.eventNames[name] || name).join(", ")
  const plural = new Intl.PluralRules(lang).select(hook.chats ? hook.chats.length : 0)
  const chats = hook.chats
    ? fill(w.someChats[plural] || w.someChats.other, { count: hook.chats.length })
    : w.allChats
  const parts = [events, chats]
  if (hook.pending > 0) parts.push(fill(w.pending, { count: number.format(hook.pending) }))
  const last = hook.last_delivery
  if (last && last.last_attempt_at) {
    let attempt = fill(w.lastDelivery, { ago: ago(Date.parse(last.last_attempt_at) / 1000) })
    if (last.last_status) attempt += " · HTTP " + last.last_status
    else if (last.last_error) attempt += " · " + last.last_error
    parts.push(attempt)
  } else {
    parts.push(w.never)
  }
  if (hook.disabled_reason) parts.push(w.reason[hook.disabled_reason])
  return parts.join(" · ")
}

function hookButton(label, className, onClick) {
  const button = element("button", className + " small", label)
  button.type = "button"
  button.addEventListener("click", () => onClick(button))
  return button
}

async function hookAction(button, pendingLabel, work) {
  const label = button.textContent
  button.disabled = true
  button.textContent = pendingLabel
  try {
    await work()
  } catch (error) {
    if (error.message !== "unauthorized") alert(error.message)
  } finally {
    button.disabled = false
    button.textContent = label
    refreshHooks()
  }
}

function hookItem(hook) {
  const item = element("li", "hook")
  const head = element("div", "hook-head")
  const status = element("span", "hook-status", w.status[hook.status])
  status.dataset.status = hook.status
  const actions = element("div", "hook-actions")
  actions.append(
    hookButton(w.test, "secondary", (button) =>
      hookAction(button, w.testing, async () => {
        const attempt = await send("webhooks/" + hook.id + "/test", "POST")
        testResults[hook.id] = attempt
      }),
    ),
    hookButton(hook.enabled ? w.pause : w.resume, "secondary", (button) =>
      hookAction(button, "…", () => send("webhooks/" + hook.id, "PATCH", { enabled: !hook.enabled })),
    ),
    hookButton(w.remove, "quiet", (button) => {
      if (confirm(w.confirmRemove)) hookAction(button, "…", () => send("webhooks/" + hook.id, "DELETE"))
    }),
  )
  head.append(status, element("span", "hook-url", hook.url), actions)
  item.append(head)
  if (hook.description) item.append(element("p", "hook-meta", hook.description))
  item.append(element("p", "hook-meta", hookMeta(hook)))
  const result = testResults[hook.id]
  if (result) {
    const text = result.ok
      ? fill(w.testOk, { ms: result.ms, status: result.status })
      : fill(w.testFailed, { error: result.error || "HTTP " + result.status })
    const line = element("p", "hook-result", text)
    line.dataset.ok = String(result.ok)
    item.append(line)
  }
  return item
}

async function refreshHooks() {
  clearTimeout(hooksTimer)
  try {
    const { webhooks } = await send("webhooks", "GET")
    $("hooks").hidden = false
    $("hooks-list").replaceChildren(...webhooks.map(hookItem))
    $("hooks-empty").hidden = webhooks.length > 0
  } catch (error) {
    if (error.message === "unauthorized") return
  }
  if (!document.hidden && $("hooks-empty").hidden) hooksTimer = setTimeout(refreshHooks, 30000)
}

function toggleForm(open) {
  $("hook-form").hidden = !open
  $("hook-add").hidden = open
  $("hook-error").hidden = true
  if (open) $("hook-url").focus()
}

$("hooks-title").textContent = w.title
$("hooks-lead").textContent = w.lead
$("hooks-empty").textContent = w.empty
$("hook-add").textContent = w.add
$("hook-url-label").textContent = w.url
$("hook-url").placeholder = w.urlHint
$("hook-events-label").textContent = w.events
$("hook-transcribe-label").textContent = w.transcribe
$("hook-create").textContent = w.create
$("hook-cancel").textContent = w.cancel
EVENT_NAMES.forEach((name) => {
  const row = element("label", "check-row")
  const box = element("input")
  box.type = "checkbox"
  box.value = name
  box.defaultChecked = name === "account.connection"
  row.append(box, element("span", "", w.eventNames[name]))
  $("hook-events").append(row)
})
$("hook-add").addEventListener("click", () => toggleForm(true))
$("hook-cancel").addEventListener("click", () => toggleForm(false))
$("hook-form").addEventListener("submit", async (event) => {
  event.preventDefault()
  const chosen = [...$("hook-events").querySelectorAll("input:checked")].map((box) => box.value)
  const events = chosen.length === EVENT_NAMES.length ? ["*"] : chosen
  const button = $("hook-create")
  button.disabled = true
  button.textContent = w.creating
  try {
    const created = await send("webhooks", "POST", {
      url: $("hook-url").value.trim(),
      events,
      transcribe_voice: $("hook-transcribe").checked,
    })
    $("hook-form").reset()
    toggleForm(false)
    field("hook-secret", w.secret, created.secret, escapeHtml(w.secretNote), true)
    $("hook-created").hidden = false
    refreshHooks()
  } catch (error) {
    if (error.message === "unauthorized") return
    $("hook-error").hidden = false
    $("hook-error").textContent = error.message
  } finally {
    button.disabled = false
    button.textContent = w.create
  }
})
show({ title: t.loading[0], lead: escapeHtml(t.loading[1]), mode: "wait", glyph: "spin" })
refresh()
`

function copyableField(id: string): string {
  return `
    <div class="field">
      <p id="${id}-label" class="field-label"></p>
      <div class="copyable">
        <code id="${id}" translate="no"></code>
        <button id="${id}-copy" class="copy" type="button"></button>
        <span id="${id}-status" class="sr-only" role="status"></span>
      </div>
      <p id="${id}-note" class="field-note" hidden></p>
    </div>`
}

export function pairingPage(accountId: string, mode: AuthMode, lang: Lang): string {
  const ux = TEXT[lang].pairing.experience
  const text = JSON.stringify(TEXT[lang].pairing).replaceAll("<", "\\u003c")
  return page({
    lang,
    title: accountId,
    accountId,
    bodyAttributes: `data-account="${accountId}" data-mode="${mode}"`,
    main: `
  <section class="hero">
    <div>
      <h1 id="title" aria-live="polite"></h1>
      <p id="who" class="who" hidden></p>
      <p id="lead" class="lead"></p>
      <p id="live" class="live" hidden><span class="dot" aria-hidden="true"></span><span id="live-text"></span><span id="bump" class="bump" aria-live="polite"></span></p>
      <ol id="steps" class="steps" hidden></ol>
      <p id="note" class="note" hidden></p>
      <p id="health" class="note" hidden></p>
      <p id="detail" class="detail" hidden></p>
      <div class="actions">
        <button id="link" class="primary" type="button" hidden></button>
      </div>
    </div>
    <div id="viewfinder" class="viewfinder" data-mode="wait">
      <div id="visual" class="visual"></div>
    </div>
  </section>
  <section id="diagnostics" class="connect" hidden>
    <div class="review-meta"><h2>${ux.title}</h2><button type="button" class="secondary" id="refresh">${ux.refresh}</button></div>
    <dl class="checks-summary">
      <div><dt>${ux.sync}</dt><dd id="sync-value"></dd></div>
      <div><dt>${ux.agent}</dt><dd id="agent-value"></dd></div>
      <div><dt>${ux.events}</dt><dd id="hooks-value"></dd></div>
    </dl>
    <p class="note" id="sync-info" hidden></p>
    <p id="behind" class="warning" role="status" hidden>${ux.behind}</p>
    <p class="note" id="verify" hidden>${ux.verify}</p>
    <details id="checks" hidden>
      <summary id="checks-title"></summary>
      <p class="note">${ux.checkNote}</p>
      <p class="note" id="check-result" role="status"></p>
      <ul id="check-rows"></ul>
      <div id="check-pager" class="actions" hidden>
        <button class="secondary" id="check-prev" type="button">${ux.prev}</button>
        <button class="secondary" id="check-next" type="button">${ux.next}</button>
      </div>
    </details>
    <p class="note">${ux.receipts}</p>
    <details id="reviews">
      <summary>${ux.reviews}</summary>
      <p class="note">${ux.reviewNote}</p>
      <div class="review-meta review-controls">
        <label class="check-row"><input type="checkbox" id="review-unread"> ${ux.onlyUnread}</label>
        <button type="button" class="secondary" id="review-refresh">${ux.refresh}</button>
      </div>
      <p class="note" id="review-result" role="status"></p>
      <ul id="review-rows"></ul>
      <div id="review-pager" class="actions" hidden>
        <button class="secondary" id="review-prev" type="button">${ux.prev}</button>
        <button class="secondary" id="review-next" type="button">${ux.next}</button>
      </div>
    </details>
    <details id="usage" hidden>
      <summary>${ux.usage} <span id="budget"></span></summary>
      <div class="usage-grid">
        <div>
          <label for="ai-meter">${ux.aiDaily}</label>
          <progress id="ai-meter" value="0" max="9000"></progress>
          <div id="ai-meter-value"></div>
          <p class="note" id="media-today"></p>
          <p class="note" id="allowance"></p>
        </div>
        <div>
          <div id="runtime-group" hidden>
            <label for="runtime-meter" id="runtime-label"></label>
            <progress id="runtime-meter" value="0" max="400000"></progress>
            <div id="runtime-meter-value"></div>
          </div>
          <p class="note" id="database"></p>
          <p class="note">${ux.estimate}</p>
        </div>
      </div>
    </details>
    <p class="warning" id="budget-note" hidden></p>
    <details id="metrics" hidden>
      <summary>${ux.activityMonth}</summary>
      <div id="ops-totals"></div>
      <p class="note" id="ops-since"></p>
      <p class="note">${ux.reopened}</p>
      <details id="by-day">
        <summary>${ux.daily}</summary>
        <p class="note" role="status" id="ops-loading">${TEXT[lang].pairing.loading[0]}</p>
        <ol id="ops-days"></ol>
      </details>
    </details>
    <details id="report">
      <summary>${ux.activity}</summary>
      <p id="diagnostic-info" class="note"></p>
      <p id="send-stats" class="note"></p>
      <ul id="activity"></ul>
      <p class="note">${ux.privacy}</p>
      <div class="actions"><button id="report-copy" class="secondary" type="button">${ux.copy}</button></div>
      <pre class="feedback" role="status" id="report-feedback"></pre>
    </details>
  </section>
  <section id="connect" class="connect" hidden>
    <h2 id="connect-title"></h2>
    <p id="connect-lead"></p>
    ${copyableField("endpoint")}
    <p class="note">${TEXT[lang].pairing.accessHint}</p>
    <h3>${ux.try}</h3>
    <div id="prompts"></div>
    <details><summary>${TEXT[lang].pairing.tools}</summary>${["codex", "claude", "pi"].map(copyableField).join("")}</details>
  </section>
  <section id="hooks" class="connect" hidden>
    <h2 id="hooks-title"></h2>
    <p id="hooks-lead"></p>
    <ul id="hooks-list" class="hooks-list"></ul>
    <p id="hooks-empty" class="empty" hidden></p>
    <div id="hook-created" class="hook-created" hidden>${copyableField("hook-secret")}</div>
    <div class="actions"><button id="hook-add" class="secondary" type="button"></button></div>
    <form id="hook-form" class="hook-form" hidden>
      <label class="block" for="hook-url" id="hook-url-label"></label>
      <input id="hook-url" type="url" required autocomplete="off" spellcheck="false">
      <fieldset><legend id="hook-events-label"></legend><div id="hook-events" class="checks"></div></fieldset>
      <label class="check-row wide"><input id="hook-transcribe" type="checkbox"><span id="hook-transcribe-label"></span></label>
      <p id="hook-error" class="detail" hidden></p>
      <div class="actions">
        <button id="hook-create" class="primary" type="submit"></button>
        <button id="hook-cancel" class="secondary" type="button"></button>
      </div>
    </form>
  </section>
  <details id="settings" class="connect" hidden><summary>${ux.actions}</summary>
    <div class="actions">
        <button id="unlink" class="quiet" type="button" hidden></button>
        <button id="erase" class="quiet" type="button" hidden></button>
    </div>
  </details>`,
    scripts: `<script type="application/json" id="text">${text}</script>
<script>${SCRIPT}</script>`,
  })
}
