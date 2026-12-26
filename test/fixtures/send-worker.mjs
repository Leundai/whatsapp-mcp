// Local workerd fixture, never included in the deployed entry point.
import { DurableObject } from "cloudflare:workers"
import { SendGuard } from "../../src/store/sends"
import { Archive } from "../../src/store/archive"
import { readOperations } from "../../src/store/operations"
export class Probe extends DurableObject {
  archive = new Archive(this.ctx.storage)
  guard = new SendGuard(this.ctx.storage, () => "500@lid")
  async attempt(data) {
    if (data.mode === "status") return await this.guard.status({ idempotency_key: data.key })
    if (data.mode === "summary") return this.guard.summary()
    if (data.mode === "daily") return readOperations(this.ctx.storage, Date.now(), true)
    const chat = "501@lid"
    try {
      return await this.guard.run(
        { chat, prefix: "", parts: [chat, data.text, ""], key: data.key },
        async (reserve) => {
          await scheduler.wait(15)
          const id = reserve()
          const row = this.ctx.storage.sql
            .exec("SELECT pending_chat FROM send_attempts WHERE message_id=?", id)
            .one()
          if (row.pending_chat !== chat) throw new Error("missing reservation")
          await fetch("https://fake.invalid/handoff", { method: "POST", body: id })
          if (data.mode === "abort")
            this.ctx.abort("simulate object eviction after external handoff")
          if (data.mode === "lost") throw new Error("lost response")
          return id
        },
      )
    } catch (e) {
      return { code: e.code || "unexpected", ref: e.sendReference }
    }
  }
}
export default {
  async fetch(req, env) {
    const data = await req.json()
    try {
      return Response.json(await env.TEST.getByName("isolated").attempt(data))
    } catch {
      return Response.json({ error: "stopped" })
    }
  },
}
