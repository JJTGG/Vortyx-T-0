// Serialize work for one adapter instance and logical scope in this process.
// This is not a distributed lock, transaction, or durable idempotency ledger.
const tails = new WeakMap<object, Map<string, Promise<void>>>()

export async function runSerial<T>(owner: object, scope: string, task: () => Promise<T>): Promise<T> {
  let scopes = tails.get(owner)
  if (!scopes) {
    scopes = new Map()
    tails.set(owner, scopes)
  }
  const previous = scopes.get(scope) ?? Promise.resolve()
  let release!: () => void
  const tail = new Promise<void>(resolve => { release = resolve })
  scopes.set(scope, tail)
  await previous
  try {
    return await task()
  } finally {
    release()
    if (scopes.get(scope) === tail) scopes.delete(scope)
  }
}
