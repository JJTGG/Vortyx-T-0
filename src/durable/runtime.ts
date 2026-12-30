import path from "node:path"
import { DurableStore } from "@/durable/store"
import { DurableService } from "@/durable/service"
import { FileUserStateStore } from "@/state/file-store"

declare global {
  var __vortyxDurable: DurableService | undefined
  var __vortyxScheduler: ReturnType<typeof setInterval> | undefined
}

export function durableRuntime(): DurableService {
  if (!globalThis.__vortyxDurable) {
    const root = path.join(process.cwd(), ".vortyx")
    globalThis.__vortyxDurable = new DurableService(
      new DurableStore(process.env.VORTYX_DB_PATH || path.join(root, "runtime.sqlite")),
      undefined, undefined, new FileUserStateStore(path.join(root, "state")),
    )
  }
  return globalThis.__vortyxDurable
}

export function startScheduler(): void {
  if (globalThis.__vortyxScheduler) return
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      const runtime = durableRuntime()
      await runtime.tick()
      const report = runtime.schedulerReport()
      if (report && report.checked > 0) console.info("Vortyx scheduler batch", JSON.stringify(report))
    }
    catch { console.error("Vortyx scheduler unavailable; will retry") }
    finally { running = false }
  }
  globalThis.__vortyxScheduler = setInterval(() => { void tick() }, 5000)
  globalThis.__vortyxScheduler.unref()
  void tick()
}
