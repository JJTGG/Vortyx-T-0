import path from "node:path"
import { ProactivityEngine } from "@/engine/engine"
import { InMemoryInteractionDelivery } from "@/interaction/in-memory-delivery"
import { InMemoryInteractionHistory } from "@/interaction/in-memory-history"
import { InMemoryDecisionLog } from "@/decision-log/in-memory"
import { InMemoryWaitQueue } from "@/wait/in-memory"
import { InMemoryFeedbackRecorder } from "@/feedback/in-memory"
import { FileUserStateStore } from "@/state/file-store"
import type { UserStateStore } from "@/state/store"
import type { ProcessUserEventDependencies } from "@/application/process-user-event"

// Local runtime isolation, not authentication or durable multi-tenant storage.
const MAX_USER_SCOPES = 1000
type UserDependencies = ProcessUserEventDependencies & {
  feedback: InMemoryFeedbackRecorder
  delivery: InMemoryInteractionDelivery
  interactionHistory: InMemoryInteractionHistory
  decisionLog: InMemoryDecisionLog
  waitQueue: InMemoryWaitQueue
}

export type VortyxRuntime = {
  stateStore: UserStateStore
  dependenciesFor(userId: string): UserDependencies
}

export function createVortyxRuntime(
  stateStore: UserStateStore = new FileUserStateStore(path.join(process.cwd(), ".vortyx", "state")),
  now: () => string = () => new Date().toISOString(),
): VortyxRuntime {
  const scopes = new Map<string, UserDependencies>()
  return {
    stateStore,
    dependenciesFor(userId) {
      if (!/^[a-zA-Z0-9_-]+$/.test(userId)) throw Error("User ID contains invalid characters")
      const existing = scopes.get(userId)
      if (existing) return existing
      if (scopes.size >= MAX_USER_SCOPES) throw Error("Local runtime user scope capacity reached")
      const interactionHistory = new InMemoryInteractionHistory()
      const feedback = new InMemoryFeedbackRecorder()
      const dependencies: UserDependencies = {
        stateStore,
        scopeUserId: userId,
        now,
        feedback,
        engine: new ProactivityEngine(undefined, feedback, interactionHistory),
        delivery: new InMemoryInteractionDelivery(),
        decisionLog: new InMemoryDecisionLog(),
        interactionHistory,
        waitQueue: new InMemoryWaitQueue(),
      }
      scopes.set(userId, dependencies)
      return dependencies
    },
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __vortyxRuntime: VortyxRuntime | undefined
}

export function getVortyxRuntime(): VortyxRuntime {
  globalThis.__vortyxRuntime ??= createVortyxRuntime()
  return globalThis.__vortyxRuntime
}
