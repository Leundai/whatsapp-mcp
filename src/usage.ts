import { addCounts, DAY_MS, dayStart, type readOperations } from "./store/operations"
import type { SqlDatabase } from "./store/sql"
import type { SpeechModel } from "./transcribe"
import type { VisionModel } from "./view-media"

// This is a local estimate for optional inference, never an account billing API.
// Rates: https://developers.cloudflare.com/workers-ai/platform/pricing/
const INCLUDED = 10_000
const LIMIT = 9_000 // Leave room for rounding, late usage and other clients.
const PER_MINUTE: Record<SpeechModel, number> = {
  "@cf/openai/whisper-large-v3-turbo": 46.63,
  "@cf/deepgram/nova-3": 472.73,
}
const PER_MILLION: Record<VisionModel, [number, number]> = {
  "@cf/mistralai/mistral-small-3.1-24b-instruct": [31876, 50488],
  "@cf/meta/llama-4-scout-17b-16e-instruct": [24545, 77273],
}

function duration(seconds?: number | null) {
  return seconds && Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 0
}

// A synchronous reservation before the AI call prevents concurrent requests
// from all spending the same remaining allowance. Failed/abandoned calls keep
// their reservation. Only a provider measurement can reduce the estimate.
export class AiBudget {
  constructor(private readonly db: SqlDatabase) {}

  private reserve(neurons: number, seconds: number | null) {
    const now = Date.now()
    const day = dayStart(now)
    const spent =
      this.db.sql
        .exec<{ estimated_neurons: number }>(
          "SELECT estimated_neurons FROM operations_daily WHERE day=?",
          day,
        )
        .next().value?.estimated_neurons ?? 0
    if (spent + neurons > LIMIT) {
      addCounts(this.db, { ai_limited: 1 }, now)
      throw new Error(
        "This request exceeds the local AI budget. Use saved text or a shorter note. The daily allowance resets at 00:00 UTC.",
      )
    }
    const unknown = seconds === 0 ? 1 : 0
    addCounts(
      this.db,
      {
        estimated_neurons: neurons,
        ...(seconds === null
          ? { image_jobs: 1 }
          : { voice_jobs: 1, voice_seconds: seconds, unknown_durations: unknown }),
      },
      now,
    )
    let settled = false
    return (measured: number, measuredSeconds = 0) => {
      if (settled || !Number.isSafeInteger(measured) || measured <= 0) return
      settled = true
      const delta = measured - neurons
      const extraSeconds = measuredSeconds - (seconds ?? 0)
      if (!delta && !extraSeconds && !unknown) return
      // Charge the original UTC day even if inference finished after midnight.
      // Never recreate a pruned or erased row on a late response.
      this.db.sql.exec(
        `UPDATE operations_daily SET estimated_neurons=estimated_neurons+?,
         voice_seconds=voice_seconds+?, unknown_durations=unknown_durations-?
         WHERE day=? AND first_at<=? AND estimated_neurons>=? AND unknown_durations>=?`,
        delta,
        extraSeconds,
        unknown,
        day,
        now,
        neurons,
        unknown,
      )
    }
  }

  voice(model: SpeechModel, seconds?: number | null) {
    const price = (s: number) => Math.ceil((s * PER_MINUTE[model]) / 60)
    const declared = duration(seconds)
    // Missing duration reserves five minutes until Whisper reports a length.
    const finish = this.reserve(price(declared || 300), declared)
    return (actual?: number) => {
      const observed = duration(actual)
      if (observed) finish(price(observed), observed)
    }
  }

  image(model: VisionModel) {
    // Reserve space for the image prompt and at most 700 output tokens.
    const finish = this.reserve(256, null)
    return (usage?: { prompt_tokens?: number; completion_tokens?: number }) => {
      const input = usage?.prompt_tokens,
        output = usage?.completion_tokens
      if (input === undefined || output === undefined || input < 0 || output < 0) return
      const [inRate, outRate] = PER_MILLION[model]
      finish(Math.ceil((input * inRate + output * outRate) / 1_000_000))
    }
  }
}

export function usageReport(
  today: ReturnType<typeof readOperations>["today"],
  now: number,
  storageBytes: number | undefined,
  alwaysOn: boolean,
) {
  // This projection only covers one object. It assumes a full 31-day cycle
  // at the Worker default of 128 MB. Never present it as a measured invoice.
  return {
    scope: "this_connector",
    database_bytes: storageBytes ?? null,
    runtime: {
      always_on: alwaysOn,
      projection_days: 31,
      projected_gb_seconds: alwaysOn ? Math.round(31 * 86400 * 0.128) : null,
      included_gb_seconds: 400000,
    },
    ai: {
      resets_at: new Date(dayStart(now) + DAY_MS).toISOString(),
      estimated_neurons: today.estimated_neurons,
      local_limit: LIMIT,
      daily_included: INCLUDED,
      voice_jobs: today.voice_jobs,
      voice_seconds: today.voice_seconds,
      unknown_durations: today.unknown_durations,
      image_jobs: today.image_jobs,
      limited: today.ai_limited,
    },
  }
}
