import path from "node:path"
import { DurableStore } from "@/durable/store"
import { DurableService } from "@/durable/service"
import { FileUserStateStore } from "@/state/file-store"
import { startSchedulerLoop, type SchedulerHandle } from "@/durable/scheduler"

declare global {
  var __vortyxDurable: DurableService | undefined
  var __vortyxScheduler: SchedulerHandle | undefined
}

export type SchedulerMode = "web" | "worker"

export function schedulerMode(env: Record<string, string | undefined> = process.env): SchedulerMode {
  const mode = env.VORTYX_SCHEDULER_MODE ?? "web"
  if (mode !== "web" && mode !== "worker") throw Error("Invalid VORTYX_SCHEDULER_MODE")
  if (mode === "worker" && (!env.VORTYX_DB_PATH || !path.isAbsolute(env.VORTYX_DB_PATH))) {
    throw Error("Worker mode requires an absolute VORTYX_DB_PATH")
  }
  return mode
}

export function createDurableRuntime(): { service: DurableService; close: () => void } {
  schedulerMode()
  const root = path.join(process.cwd(), ".vortyx")
  const store = new DurableStore(process.env.VORTYX_DB_PATH || path.join(root, "runtime.sqlite"))
  return {
    service: new DurableService(store, undefined, undefined, new FileUserStateStore(path.join(root, "state"))),
    close: () => store.close(),
  }
}

export function durableRuntime(): DurableService {
  if (!globalThis.__vortyxDurable) {
    globalThis.__vortyxDurable = createDurableRuntime().service
  }
  return globalThis.__vortyxDurable
}

export function startScheduler(): void {
  if (schedulerMode() !== "web" || globalThis.__vortyxScheduler) return
  globalThis.__vortyxScheduler = startSchedulerLoop(durableRuntime, { keepAlive: false })
}
