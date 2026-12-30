import { describe, expect, it } from "vitest"
import { authenticate, requireScope, readBody } from "@/api/security"
const token = "a".repeat(40)
const config = JSON.stringify({ alice: token, bob: "b".repeat(40) })
const req = (authorization?: string) => new Request("http://localhost/api/state", { headers: authorization ? { authorization } : {} })
describe("API security", () => {
  it("fails closed for missing or malformed config", () => {
    for (const bad of ["", "{", "{}", JSON.stringify({ alice: token, bob: token })]) {
      expect(() => authenticate(req("Bearer " + token), bad)).toThrow("not configured")
    }
  })
  it("binds valid tokens to one user and rejects cross-user claims", () => {
    expect(authenticate(req("Bearer " + token), config)).toBe("alice")
    expect(() => requireScope("alice", "bob")).toThrow("scope mismatch")
    expect(() => authenticate(req(), config)).toThrow("Authentication")
    expect(() => authenticate(req("Bearer " + "x".repeat(40)), config)).toThrow("Invalid credentials")
  })
  it("rejects oversized streamed bodies and non-object JSON", async () => {
    const body = (value: string) => new Request("http://localhost", { method: "POST", headers: { "content-type": "application/json" }, body: value })
    await expect(readBody(body("x".repeat(65537)))).rejects.toMatchObject({ status: 413 })
    await expect(readBody(body("[]"))).rejects.toMatchObject({ status: 400 })
    expect(await readBody(body('{"ok":true}'))).toEqual({ ok: true })
  })
})
