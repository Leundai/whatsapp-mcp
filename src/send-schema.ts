import { z } from "zod"
import type { SendLookup } from "./store/sends"

export const sendKey = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (value) => value.trim() === value && !/\p{Cc}/u.test(value),
    "Use a nonblank retry key without surrounding spaces or control characters.",
  )
  .describe(
    "Generate an opaque unique key per approved send. Keep it unchanged for retries for 24 hours. Do not include names or message text.",
  )

export const sendLookup = z
  .object({
    idempotency_key: sendKey.optional(),
    send_reference: z
      .uuid()
      .optional()
      .describe("Opaque reference returned by a send or an uncertain outcome."),
  })
  .refine(
    (input) => Boolean(input.idempotency_key) !== Boolean(input.send_reference),
    "Provide exactly one idempotency_key or send_reference.",
  )

export function lookupOf(input: z.output<typeof sendLookup>): SendLookup {
  return input.send_reference
    ? { send_reference: input.send_reference }
    : { idempotency_key: input.idempotency_key! }
}
