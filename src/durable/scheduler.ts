import type { DurableService } from "@/durable/service"

export const SCHEDULER_INTERVAL_MS = 5000
export type SchedulerHandle = { stop(): Promise<void> }

/** Schedule only after the preceding batch has settled. Stop drains that batch. */
export function startSchedulerLoop(
  runtime: () => Pick<DurableService, "tick" | "schedulerReport">,
  options: { keepAlive: boolean; intervalMs?: number },
): SchedulerHandle {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: Promise<void>
  const run = async () => {
    try {
      const service = runtime()
      await service.tick()
      const report = service.schedulerReport()
      if (report && report.checked > 0) console.info("Vortyx scheduler batch", JSON.stringify(report))
    } catch {
      console.error("Vortyx scheduler unavailable; will retry")
    } finally {
      if (!stopped) {
        timer = setTimeout(() => { active = run() }, options.intervalMs ?? SCHEDULER_INTERVAL_MS)
        if (!options.keepAlive) timer.unref()
      }
    }
  }
  active = run()
  return {
    async stop() {
      stopped = true
      clearTimeout(timer)
      await active
    },
  }
}
