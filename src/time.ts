// Reuse the formatter while walking a page of messages from one account.
let cached: { zone: string; formatter: Intl.DateTimeFormat } | undefined
function formatter(timeZone: string) {
  if (cached?.zone === timeZone) return cached.formatter
  const next = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })
  cached = { zone: timeZone, formatter: next }
  return next
}
function offsetAt(instantMs: number, timeZone: string): number {
  const parts = formatter(timeZone).formatToParts(new Date(instantMs))
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((entry) => entry.type === type)?.value ?? 0)
  const wallAsUtc = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  )
  return wallAsUtc - Math.floor(instantMs / 1000) * 1000
}

// `YYYY-MM-DD HH:mm`.
export function formatLocal(unixSeconds: number, timeZone: string): string {
  const ms = unixSeconds * 1000
  return new Date(ms + offsetAt(ms, timeZone)).toISOString().slice(0, 16).replace("T", " ")
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const TIME =
  /^\d{4}-\d{2}-\d{2}[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i

// Without an offset the input is wall-clock time in `timeZone`; a bare date is its midnight.
export function parseLocal(input: string, timeZone: string): number {
  const text = input.trim()
  const day = text.slice(0, 10)
  const date = Date.parse(day + "T00:00:00Z")
  const match = TIME.exec(text)
  if (
    (!match && !DATE_ONLY.test(text)) ||
    !Number.isFinite(date) ||
    new Date(date).toISOString().slice(0, 10) !== day
  )
    throw new Error("Use a valid calendar date (YYYY-MM-DD) or an ISO date and time.")
  if (match?.[1]) {
    const instant = Date.parse(text.replace(" ", "T"))
    if (!Number.isFinite(instant))
      throw new Error("Invalid time zone offset. Use an ISO date and time.")
    return Math.floor(instant / 1000)
  }
  const wall = match ? Date.parse(text.replace(" ", "T") + "Z") : date
  if (!Number.isFinite(wall)) throw new Error("Invalid local time.")
  // Two passes settle the offset across a DST transition.
  const first = wall - offsetAt(wall, timeZone)
  const instant = wall - offsetAt(first, timeZone)
  if (instant + offsetAt(instant, timeZone) !== wall)
    throw new Error("This local time does not exist. Supply an explicit ISO offset.")
  return Math.floor(instant / 1000)
}
