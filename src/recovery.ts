// Only store connection metadata. Never persist QR codes, raw errors or message data.
export interface Health {
  lastOpen: number | null
  lastDrop: number | null
  reason: number | "timeout" | "startup" | "transport" | null
  failures: number
  retryAt: number | null
}

export const initialHealth: Health = {
  lastOpen: null,
  lastDrop: null,
  reason: null,
  failures: 0,
  retryAt: null,
}

export function dropped(
  health: Health,
  reason: Health["reason"],
  now: number,
  jitter = Math.random(),
): Health {
  const failures = health.failures + 1
  const delay = Math.min(60_000, 2000 * 2 ** Math.min(failures - 1, 5))
  return {
    lastOpen: health.lastOpen,
    lastDrop: now,
    reason,
    failures,
    retryAt: now + delay + Math.floor(jitter * 1000),
  }
}

export function opened(health: Health, now: number): Health {
  return { ...health, lastOpen: now, failures: 0, retryAt: null }
}

// The pre-1.0 deployment stored wants_connection but had no owner or linked flag.
// Only restore a device that the WhatsApp auth store confirms is registered.
export async function restoreLegacyLink(
  kv: { get(key: string): unknown; put(key: string, value: unknown): void },
  identity: () => Promise<string | null>,
): Promise<boolean> {
  if (kv.get("linked") !== undefined || !kv.get("wants_connection")) return false
  const owner = await identity()
  if (!owner || (kv.get("owner") && kv.get("owner") !== owner)) return false
  kv.put("owner", owner)
  kv.put("linked", true)
  return true
}
