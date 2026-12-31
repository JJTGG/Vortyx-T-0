import { afterEach, describe, expect, it, vi } from "vitest"
import { schedulerMode, startScheduler } from "@/durable/runtime"
import { startSchedulerLoop } from "@/durable/scheduler"

afterEach(async () => {
  await globalThis.__vortyxScheduler?.stop()
  globalThis.__vortyxScheduler = undefined
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("scheduler ownership and lifecycle", () => {
  it("defaults to web mode and rejects invalid or ambiguous worker configuration", () => {
    expect(schedulerMode({})).toBe("web")
    expect(schedulerMode({ VORTYX_SCHEDULER_MODE: "web" })).toBe("web")
    expect(() => schedulerMode({ VORTYX_SCHEDULER_MODE: "other" })).toThrow()
    expect(() => schedulerMode({ VORTYX_SCHEDULER_MODE: "worker" })).toThrow()
    expect(() => schedulerMode({ VORTYX_SCHEDULER_MODE: "worker", VORTYX_DB_PATH: "relative.sqlite" })).toThrow()
    expect(schedulerMode({ VORTYX_SCHEDULER_MODE: "worker", VORTYX_DB_PATH: "/private/runtime.sqlite" })).toBe("worker")
  })

  it("does not install a web timer when the independent worker owns scheduling", () => {
    vi.stubEnv("VORTYX_SCHEDULER_MODE", "worker")
    vi.stubEnv("VORTYX_DB_PATH", "/private/runtime.sqlite")
    startScheduler()
    expect(globalThis.__vortyxScheduler).toBeUndefined()
  })

  it("starts immediately, prevents overlap and drains active work before stopping", async () => {
    vi.useFakeTimers()
    let finish!: () => void
    const tick = vi.fn(() => new Promise<number>(resolve => { finish = () => resolve(0) }))
    const handle = startSchedulerLoop(() => ({ tick, schedulerReport: () => null }), { keepAlive: true })
    expect(tick).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(tick).toHaveBeenCalledTimes(1)
    let drained = false
    const stopping = handle.stop().then(() => { drained = true })
    await Promise.resolve()
    expect(drained).toBe(false)
    finish()
    await stopping
    expect(drained).toBe(true)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(tick).toHaveBeenCalledTimes(1)
    await handle.stop()
  })

  it("retries a failed batch and cancels a pending delay on stop", async () => {
    vi.useFakeTimers()
    vi.spyOn(console, "error").mockImplementation(() => {})
    const tick = vi.fn<() => Promise<number>>().mockRejectedValueOnce(Error("private")).mockResolvedValue(0)
    const handle = startSchedulerLoop(() => ({ tick, schedulerReport: () => null }), { keepAlive: true })
    await vi.advanceTimersByTimeAsync(5000)
    expect(tick).toHaveBeenCalledTimes(2)
    expect(console.error).toHaveBeenCalledWith("Vortyx scheduler unavailable; will retry")
    await handle.stop()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(tick).toHaveBeenCalledTimes(2)
  })
})
