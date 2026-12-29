import { expect, it, vi } from "vitest"
import { drain } from "../src/delivery/drain"

it("waits for every loop to stop", async () => {
  let release!: () => void
  const slow = new Promise<void>((r) => {
    release = r
  })
  let done = false
  const all = drain([Promise.resolve(), slow], 60_000).then(() => {
    done = true
  })
  await new Promise((r) => setTimeout(r, 10))
  expect(done).toBe(false)
  release()
  await all
})

it("gives up at the time limit when a loop does not stop", async () => {
  vi.useFakeTimers()
  try {
    let done = false
    const all = drain([new Promise<void>(() => {})], 10_000).then(() => {
      done = true
    })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await all
  } finally {
    vi.useRealTimers()
  }
})
