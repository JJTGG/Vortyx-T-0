// Node 24 executes the same TypeScript implementation as the web runtime.
import { registerHooks } from "node:module"

// Restrict resolution to the repository's static source alias. No dependency on Next.js.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      return nextResolve(new URL("../src/" + specifier.slice(2) + ".ts", import.meta.url).href, context)
    }
    return nextResolve(specifier, context)
  },
})

let runtime
let scheduler
let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  const deadline = setTimeout(() => {
    console.error("Vortyx worker shutdown deadline exceeded")
    process.exit(1)
  }, 30_000)
  try {
    await scheduler?.stop()
    runtime?.close()
    console.info("Vortyx worker stopped")
    process.exitCode = 0
  } catch {
    console.error("Vortyx worker shutdown failed")
    process.exitCode = 1
  } finally {
    clearTimeout(deadline)
  }
}

try {
  const { schedulerMode, createDurableRuntime } = await import("../src/durable/runtime.ts")
  const { startSchedulerLoop } = await import("../src/durable/scheduler.ts")
  if (schedulerMode() !== "worker") throw Error("Worker mode must be explicit")
  runtime = createDurableRuntime()
  process.on("SIGTERM", shutdown)
  process.on("SIGINT", shutdown)
  scheduler = startSchedulerLoop(() => runtime.service, { keepAlive: true })
  console.info("Vortyx worker started")
} catch {
  console.error("Vortyx worker startup failed; check scheduler mode, absolute database path and storage")
  process.exitCode = 1
  runtime?.close()
}
