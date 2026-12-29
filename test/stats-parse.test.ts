import { describe, expect, it } from "vitest"
import {
  decodeButton,
  encodeButton,
  parseStats,
  type Target,
  TOKEN_METRICS,
} from "../src/stats/parse"

const token = `0x${"ab".repeat(20)}`

describe("parseStats", () => {
  it("defaults to the overview over 30 days", () => {
    expect(parseStats("")).toEqual({ name: null, metric: null, window: "30d" })
  })
  it("reads a name, a metric and a time", () => {
    expect(parseStats("hkt price 7d")).toEqual({ name: "hkt", metric: "price", window: "7d" })
  })
  it("keeps spaces in a name", () => {
    expect(parseStats("Ink Bunnies floor 90D")).toEqual({
      name: "Ink Bunnies",
      metric: "floor",
      window: "90d",
    })
    expect(parseStats("Ink Bunnies")).toMatchObject({ name: "Ink Bunnies", metric: null })
  })
  it("reads the metric aliases", () => {
    expect(parseStats("x holders")).toMatchObject({ metric: "owners" })
    expect(parseStats("x buys/sells")).toMatchObject({ metric: "trades" })
    expect(parseStats("x top sales")).toMatchObject({ name: "x", metric: "top" })
  })
  it("takes one word as a name, even when it is also a metric", () => {
    expect(parseStats("top")).toMatchObject({ name: "top", metric: null })
  })
  it("rejects a time it does not have", () => {
    expect(parseStats("hkt price 45d")).toEqual({ error: "time" })
  })
})

describe("button data", () => {
  const targets: Target[] = [
    { kind: "overview" },
    { kind: "tokens" },
    { kind: "nfts" },
    { kind: "platform", key: "sentrylauncher" },
    { kind: "token", address: token },
    { kind: "nft", address: token },
  ]
  it("round-trips every target within Telegram's 64 bytes", () => {
    for (const target of targets) {
      for (const metric of TOKEN_METRICS) {
        const data = encodeButton({ asker: 9_999_999_999, target, metric, window: "90d" })
        expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64)
        expect(decodeButton(data)).toEqual({
          asker: 9_999_999_999,
          target,
          metric,
          window: "90d",
        })
      }
    }
  })
  it("returns null for data it did not write", () => {
    expect(decodeButton("st:1:5d:0:o")).toBeNull()
    expect(decodeButton("st:1:7d:99:o")).toBeNull()
    expect(decodeButton("st:1:7d:0:kzz")).toBeNull()
  })
})
