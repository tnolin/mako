import { readFileSync } from "node:fs"
import { expect, it } from "vitest"

const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")

it("pins every action to a commit SHA", () => {
  const uses = ci.split("\n").filter((l) => /^\s*-?\s*uses:/.test(l))
  expect(uses.length).toBeGreaterThan(0)
  for (const line of uses) expect(line).toMatch(/@[0-9a-f]{40}( #.*)?$/)
})

it("runs the check, secrets, audit, codeql and guard jobs", () => {
  const jobs = ci.split(/^jobs:\n/m)[1]!
  const names = [...jobs.matchAll(/^ {2}([a-z]+):\s*$/gm)].map((m) => m[1])
  expect(names).toEqual(["check", "secrets", "audit", "codeql", "guard"])
  expect(ci).toMatch(/node: \[22, 24\]/)
})

it("never runs on pull_request_target", () => {
  expect(ci).not.toContain("pull_request_target")
})
