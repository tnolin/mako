import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import { createPrices, NATIVE, parseHookit, parseKraken, parseXstocks } from "../src/prices"

const fixture = (f: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/prices/${f}`, import.meta.url), "utf8"))
const NVDAX = "0xa8ddb5cd96b5222afe198316e9a57caa642850d5"
const WAMZNX = "0x910cabde3eba7fc1ce64fd14bd680b9f60fa0f90"
const USDG = "0xe343167631d89b6ffc58b88d6b7fb0228795491d"
const USDC = "0x2d270e6886d130d724215a266106e6832161eaed"
const USDT0 = "0x0200c29006150606b650577bbe7b6248f58470c1"
const WETH = "0x4200000000000000000000000000000000000006"
const KBTC = "0x73e0c0d45e048d25fc26fa3159b0aa04bfa4db98"
const UNIBTC = "0xd3c8da379d71a33bfee8875f87ac2748beb1d58d"
const SOLVBTC = "0xae4efbc7736f963982aacb17efa37fcbab924cb3"
const HKT = "0xcf010ba185fd6ee6027b141e2c32614d673f8258"
const WANTX = "0xabec6aeab037b77c09a2a99264f9c81a35b02649"
const SENTRY = "0x33fff28d963ecd1af7bfcffd271b688a137d46b8"
/** A valid Hookit response that prices no currency these tests ask about (synthetic). */
const UNRELATED = { pools: [{ quoteAddress: `0x${"ee".repeat(20)}`, quoteUsd: 1 }] }

describe("parsers", () => {
  it("reads the ETH/USD last trade from Kraken", () => {
    expect(parseKraken(fixture("kraken-ethusd.json"))).toBeGreaterThan(100)
    expect(parseKraken({ error: ["EQuery:Unknown asset pair"], result: {} })).toBeNull()
  })

  it("reads wrapper prices and symbols from InkyPump, keyed by lowercase wrapper", () => {
    const m = parseXstocks(fixture("inkypump-quote-assets.json"))
    expect(m.size).toBe(11)
    expect(m.get(NVDAX)?.symbol).toBe("NVDAx")
    expect(m.get(NVDAX)?.usd).toBeGreaterThan(1)
    const nulls = parseXstocks({
      assets: [{ wrapperAddress: "0xAB", symbol: "ABx", valuation: null }],
    })
    expect(nulls.get("0xab")).toEqual({ usd: null, symbol: "ABx" })
  })

  it("never turns a missing, empty or zero price into NaN or 0", () => {
    for (const wrapperPriceUsd of [undefined, null, "", "0", "abc"]) {
      const m = parseXstocks({
        assets: [{ wrapperAddress: "0xab", symbol: "ABx", valuation: { wrapperPriceUsd } }],
      })
      expect(m.get("0xab")?.usd).toBeNull()
    }
    for (const bad of [undefined, null, "", "0", "abc", "-1"]) {
      expect(parseKraken({ result: { XETHZUSD: { c: [bad] } } })).toBeNull()
    }
    expect(parseKraken(null)).toBeNull()
    expect(parseXstocks(null).size).toBe(0)
  })
})

describe("createPrices", () => {
  function setup(responses: Record<string, unknown>) {
    let t = 0
    const report = vi.fn()
    const fetchFn = vi.fn(async (url: string | URL) => {
      const u = String(url)
      if (u.includes("dexscreener"))
        return new Response(JSON.stringify(fixture("dexscreener-sentry.json")))
      const key = u.includes("kraken") ? "kraken" : u.includes("hookit") ? "hookit" : "inky"
      const body = key === "hookit" && !("hookit" in responses) ? UNRELATED : responses[key]
      if (body instanceof Error) throw body
      return new Response(JSON.stringify(body))
    })
    const prices = createPrices({
      fetch: fetchFn as unknown as typeof fetch,
      now: () => t,
      log: () => {},
      report,
    })
    return { prices, report, advance: (ms: number) => (t += ms) }
  }

  it("serves nothing before the first fetch, so cards show quote amounts only", () => {
    const { prices } = setup({})
    expect(prices.usd(NATIVE)).toBeNull()
    expect(prices.usd(NVDAX)).toBeNull()
    expect(prices.symbol(NATIVE)).toBe("ETH")
    expect(prices.symbol(NVDAX)).toBe("NVDAx")
    expect(prices.symbol(KBTC)).toBe("kBTC")
  })

  it("an unknown quote shows its short address", () => {
    const { prices } = setup({})
    expect(prices.symbol(`0x${"12".repeat(20)}`)).toBe("0x1212…1212")
  })

  it("InkyPump's wrapper symbol still wins for w…x wrappers", async () => {
    const { prices } = setup({
      kraken: { error: [], result: { XETHZUSD: { c: ["2500", "1"] } } },
      inky: {
        assets: [
          { wrapperAddress: NVDAX, symbol: "NVDAx", valuation: null },
          { wrapperAddress: WAMZNX, symbol: "AMZNx", valuation: null },
        ],
      },
    })
    expect(prices.symbol(WAMZNX)).toBe("wAMZNx")
    await prices.refresh()
    expect(prices.symbol(NVDAX)).toBe("NVDAx")
    expect(prices.symbol(WAMZNX)).toBe("AMZNx")
  })

  it("prices USDG, USDC and USD₮0 at $1 without any fetch", () => {
    const { prices } = setup({})
    for (const q of [USDG, USDC, USDT0]) expect(prices.usd(q)).toBe(1)
  })

  it("prices WETH like ETH, and drops it when ETH goes stale", async () => {
    const { prices, advance } = setup({
      kraken: { error: [], result: { XETHZUSD: { c: ["2500.5", "1"] } } },
      inky: { assets: [{ wrapperAddress: NVDAX, symbol: "NVDAx", valuation: null }] },
    })
    expect(prices.usd(WETH)).toBeNull()
    await prices.refresh()
    expect(prices.usd(WETH)).toBe(2500.5)
    advance(11 * 60_000)
    expect(prices.usd(WETH)).toBeNull()
  })

  it("has no USD price for kBTC, uniBTC or SolvBTC", async () => {
    const { prices } = setup({
      kraken: { error: [], result: { XETHZUSD: { c: ["2500.5", "1"] } } },
      inky: { assets: [{ wrapperAddress: NVDAX, symbol: "NVDAx", valuation: null }] },
    })
    await prices.refresh()
    for (const q of [KBTC, UNIBTC, SOLVBTC]) expect(prices.usd(q)).toBeNull()
  })

  it("serves null, not NaN or 0, when a price is null or a feed returns nothing usable", async () => {
    const { prices } = setup({
      kraken: { error: ["EQuery:Unknown asset pair"], result: {} },
      inky: { assets: [{ wrapperAddress: NVDAX, symbol: "NVDAx", valuation: null }] },
    })
    await prices.refresh()
    expect(prices.usd(NATIVE)).toBeNull()
    expect(prices.usd(NVDAX)).toBeNull()
    expect(prices.symbol(NVDAX)).toBe("NVDAx")
  })

  it("serves fresh prices and drops them when stale", async () => {
    const { prices, advance } = setup({
      kraken: { error: [], result: { XETHZUSD: { c: ["2500.5", "1"] } } },
      inky: {
        assets: [
          { wrapperAddress: NVDAX, symbol: "NVDAx", valuation: { wrapperPriceUsd: "229.75" } },
        ],
      },
    })
    await prices.refresh()
    expect(prices.usd(NATIVE)).toBe(2500.5)
    expect(prices.usd(NVDAX)).toBe(229.75)
    advance(11 * 60_000)
    expect(prices.usd(NATIVE)).toBeNull()
    expect(prices.usd(NVDAX)).toBe(229.75)
    advance(20 * 60_000)
    expect(prices.usd(NVDAX)).toBeNull()
  })

  it("keeps the last value on a failed fetch and reports once per 30-minute outage", async () => {
    const r = {
      kraken: { error: [], result: { XETHZUSD: { c: ["2500", "1"] } } } as unknown,
      inky: {
        assets: [
          { wrapperAddress: NVDAX, symbol: "NVDAx", valuation: { wrapperPriceUsd: "229.75" } },
        ],
      } as unknown,
    }
    const { prices, report, advance } = setup(r)
    await prices.refresh()
    r.kraken = new Error("network down")
    advance(5 * 60_000)
    await prices.refresh()
    expect(prices.usd(NATIVE)).toBe(2500) // last value kept while still fresh
    advance(6 * 60_000)
    await prices.refresh() // stale from here: the outage clock starts
    advance(30 * 60_000)
    await prices.refresh() // unusable for 30 minutes: one report
    await prices.refresh()
    expect(report).toHaveBeenCalledTimes(1)
    expect(report.mock.calls[0]?.[0]).toMatch(/ETH\/USD price unavailable/)
  })

  it("treats a zero-asset xStock response as a failure: keeps the old map and reports the outage", async () => {
    const r = {
      kraken: { error: [], result: { XETHZUSD: { c: ["2500", "1"] } } } as unknown,
      inky: {
        assets: [
          { wrapperAddress: NVDAX, symbol: "NVDAx", valuation: { wrapperPriceUsd: "229.75" } },
        ],
      } as unknown,
    }
    const { prices, report, advance } = setup(r)
    await prices.refresh()
    r.inky = { assets: [] }
    advance(20 * 60_000)
    await prices.refresh()
    expect(prices.usd(NVDAX)).toBe(229.75) // previous map kept while still fresh
    expect(prices.symbol(NVDAX)).toBe("NVDAx")
    advance(11 * 60_000)
    await prices.refresh() // stale from here: the outage clock starts
    expect(prices.usd(NVDAX)).toBeNull()
    advance(30 * 60_000)
    await prices.refresh()
    await prices.refresh()
    const xsReports = report.mock.calls.filter((c) =>
      /xStock\/USD price unavailable/.test(String(c[0])),
    )
    expect(xsReports).toHaveLength(1)
  })
})

describe("Hookit pair prices", () => {
  type Pool = { quoteAsset?: string; quoteAddress: string; quoteUsd: unknown }
  const recording = () => fixture("hookit-launches.json") as { pools: Pool[] }
  const recordedUsd = (quote: string) =>
    recording().pools.find((p) => p.quoteAddress === quote)?.quoteUsd as number
  /** The recorded response with each pool of `quote` given the next price of `values` (synthetic). */
  const withPrices = (quote: string, values: unknown[]) => {
    let i = 0
    return {
      pools: recording().pools.map((p) =>
        p.quoteAddress === quote ? { ...p, quoteUsd: values[i++ % values.length] } : p,
      ),
    }
  }

  const KRAKEN_BODY = { error: [], result: { XETHZUSD: { c: ["2500", "1"] } } }
  const INKY_BODY = fixture("inkypump-quote-assets.json")

  function setup(hookit: () => Response | Promise<Response>, inky: unknown = INKY_BODY) {
    let t = 0
    const report = vi.fn()
    const fetchFn = vi.fn(async (url: string | URL, _init?: RequestInit) => {
      if (String(url).includes("hookit")) return hookit()
      return new Response(JSON.stringify(String(url).includes("kraken") ? KRAKEN_BODY : inky))
    })
    const prices = createPrices({
      fetch: fetchFn as unknown as typeof fetch,
      now: () => t,
      log: () => {},
      report,
    })
    return { prices, report, fetchFn, advance: (ms: number) => (t += ms) }
  }
  const ok = (body: unknown) => () => new Response(JSON.stringify(body))

  it("prices HKT, wANTx and the other pairs InkyPump does not list", async () => {
    const { prices } = setup(ok(recording()))
    await prices.refresh()
    for (const q of [HKT, WANTX, KBTC]) expect(prices.usd(q)).toBe(recordedUsd(q))
    expect(prices.symbol(HKT)).toBe("HKT")
    expect(prices.symbol(WANTX)).toBe("wANTx")
    expect(prices.usd(UNIBTC)).toBeNull()
  })

  it("keeps the Kraken, $1 and InkyPump prices over Hookit's (synthetic)", async () => {
    const aaplx = "0x943bf64d566c32a2bcd41ac92fb63c111cc9de8f"
    const inkyUsd = parseXstocks(INKY_BODY).get(aaplx)?.usd
    const { prices } = setup(
      ok({
        pools: [NATIVE, WETH, USDG, aaplx].map((quoteAddress) => ({ quoteAddress, quoteUsd: 7 })),
      }),
    )
    await prices.refresh()
    expect(prices.usd(NATIVE)).toBe(2500)
    expect(prices.usd(WETH)).toBe(2500)
    expect(prices.usd(USDG)).toBe(1)
    expect(inkyUsd).toBeGreaterThan(7)
    expect(prices.usd(aaplx)).toBe(inkyUsd)
  })

  it("never prices ETH or WETH from Hookit, even without a Kraken price (synthetic)", async () => {
    const prices = createPrices({
      fetch: (async (url: string | URL) => {
        if (!String(url).includes("hookit")) throw new Error("down")
        return new Response(
          JSON.stringify({ pools: [NATIVE, WETH].map((q) => ({ quoteAddress: q, quoteUsd: 7 })) }),
        )
      }) as typeof fetch,
      log: () => {},
    })
    await prices.refresh()
    expect(prices.usd(NATIVE)).toBeNull()
    expect(prices.usd(WETH)).toBeNull()
  })

  it("uses Hookit's price for a pair whose InkyPump price is missing or stale (synthetic)", async () => {
    const hk = { pools: [{ quoteAddress: NVDAX, quoteUsd: 7 }] }
    const nulls = setup(ok(hk), {
      assets: [{ wrapperAddress: NVDAX, symbol: "NVDAx", valuation: null }],
    })
    await nulls.prices.refresh()
    expect(nulls.prices.usd(NVDAX)).toBe(7)
    let inkyUp = true
    let t = 0
    const stale = createPrices({
      fetch: (async (url: string | URL) => {
        if (String(url).includes("hookit")) return new Response(JSON.stringify(hk))
        if (!inkyUp) throw new Error("down")
        return new Response(JSON.stringify(INKY_BODY))
      }) as typeof fetch,
      now: () => t,
      log: () => {},
    })
    await stale.refresh()
    expect(stale.usd(NVDAX)).not.toBe(7)
    inkyUp = false
    t = 30 * 60_000
    await stale.refresh()
    expect(stale.usd(NVDAX)).toBe(7)
  })

  it("serves a price for 30 minutes, then none, and reports the outage once", async () => {
    let up = true
    const { prices, report, advance } = setup(() => {
      if (!up) throw new Error("down")
      return new Response(JSON.stringify(recording()))
    })
    await prices.refresh()
    up = false
    advance(29 * 60_000)
    await prices.refresh()
    expect(prices.usd(HKT)).toBe(recordedUsd(HKT))
    advance(60_000)
    expect(prices.usd(HKT)).toBeNull()
    await prices.refresh() // the outage clock starts here
    advance(30 * 60_000)
    await prices.refresh()
    await prices.refresh()
    const reports = report.mock.calls.filter((c) => /Hookit pair\/USD/.test(String(c[0])))
    expect(reports).toHaveLength(1)
  })

  it("keeps the last prices when a response has none (synthetic)", async () => {
    let body: unknown = recording()
    const { prices } = setup(() => new Response(JSON.stringify(body)))
    await prices.refresh()
    for (const bad of [{ pools: [] }, { error: "x" }, null]) {
      body = bad
      await prices.refresh()
      expect(prices.usd(HKT)).toBe(recordedUsd(HKT))
    }
  })

  it("reads the list every 5 minutes", async () => {
    vi.useFakeTimers()
    const { prices, fetchFn } = setup(ok(recording()))
    const calls = () => fetchFn.mock.calls.filter((c) => String(c[0]).includes("hookit")).length
    const stop = prices.start()
    expect(calls()).toBe(1)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(calls()).toBe(2)
    stop()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(calls()).toBe(2)
    vi.useRealTimers()
  })

  it("accepts a body of 16 MB and refuses a larger one (synthetic padding)", async () => {
    const json = JSON.stringify(recording())
    const sized = (bytes: number) => () => new Response(json.padEnd(bytes, " "))
    const at = setup(sized(16 * 1024 * 1024))
    await at.prices.refresh()
    expect(at.prices.usd(HKT)).toBe(recordedUsd(HKT))
    const over = setup(sized(16 * 1024 * 1024 + 1))
    await over.prices.refresh()
    expect(over.prices.usd(HKT)).toBeNull()
  })

  it("refuses redirects", async () => {
    const { prices, fetchFn } = setup(ok(recording()))
    await prices.refresh()
    const call = fetchFn.mock.calls.find((c) => String(c[0]).includes("hookit"))
    expect(call?.[0]).toBe("https://www.hookit.fun/api/launches")
    expect(call?.[1]?.redirect).toBe("error")
  })

  it("accepts only positive finite numbers as prices (synthetic)", () => {
    for (const bad of [undefined, null, "", "5", 0, -1, Number.NaN, Infinity]) {
      expect(parseHookit(withPrices(HKT, [bad])).has(HKT)).toBe(false)
      // A bad value in one pool does not count against the others.
      expect(parseHookit(withPrices(HKT, [bad, 2, 2])).get(HKT)).toBe(2)
    }
    expect(parseHookit({ pools: [null, 3, {}, { quoteAddress: 5, quoteUsd: 1 }] }).size).toBe(0)
    expect(parseHookit(null).size).toBe(0)
  })

  it("gives a pair no price when its pools differ by over 5% (synthetic)", () => {
    expect(parseHookit(withPrices(HKT, [100, 105, 100])).get(HKT)).toBe(100)
    expect(parseHookit(withPrices(HKT, [100, 105.01, 100])).has(HKT)).toBe(false)
    expect(parseHookit(withPrices(HKT, [105.01, 100, 100])).has(HKT)).toBe(false)
    expect(parseHookit(withPrices(HKT, [100, 105.01])).get(WANTX)).toBe(recordedUsd(WANTX))
  })

  it("matches an address whatever its letter case (synthetic)", () => {
    const upper = `0x${HKT.slice(2).toUpperCase()}`
    expect(parseHookit({ pools: [{ quoteAddress: upper, quoteUsd: 2 }] }).get(HKT)).toBe(2)
  })
})

describe("SENTRY price", () => {
  type Pool = {
    chainId: string
    baseToken: { address: string }
    quoteToken: { address: string }
    priceUsd?: unknown
    liquidity?: { usd: number }
  }
  const recording = () => fixture("dexscreener-sentry.json") as Pool[]
  const OTHER = `0x${"ab".repeat(20)}`
  /** The recorded pool with other fields, a thousand times as deep (synthetic). */
  const deeper = (o: Partial<Pool>): Pool => ({
    ...recording()[0]!,
    priceUsd: "999",
    liquidity: { usd: 1e9 },
    ...o,
  })
  function setup() {
    let t = 0
    let body: unknown = recording()
    const report = vi.fn()
    const fetchFn = vi.fn(async (url: string | URL, _init?: RequestInit) => {
      const u = String(url)
      if (!u.includes("dexscreener")) return new Response(JSON.stringify(UNRELATED))
      if (body instanceof Error) throw body
      return new Response(typeof body === "string" ? body : JSON.stringify(body))
    })
    const prices = createPrices({
      fetch: fetchFn as unknown as typeof fetch,
      now: () => t,
      log: () => {},
      report,
    })
    const read = async (next: unknown = body) => {
      body = next
      await prices.refresh()
      return prices.usd(SENTRY)
    }
    return { prices, report, fetchFn, read, advance: (ms: number) => (t += ms) }
  }

  it("reads the price of the recorded ETH pool, and refuses redirects", async () => {
    const { prices, read, fetchFn } = setup()
    expect(await read()).toBe(0.006516)
    expect(prices.symbol(SENTRY)).toBe("SENTRY")
    const call = fetchFn.mock.calls.find((c) => String(c[0]).includes("dexscreener"))
    expect(call?.[0]).toBe(`https://api.dexscreener.com/token-pairs/v1/ink/${SENTRY}`)
    expect(call?.[1]?.redirect).toBe("error")
  })

  it("takes the USDC pool when the recorded list has no ETH pool", async () => {
    const noEth = recording().filter((p) => p.quoteToken.address !== NATIVE)
    expect(await setup().read(noEth)).toBe(0.006409)
  })

  it("takes the deepest pool against ETH, WETH or a stablecoin (synthetic)", async () => {
    for (const address of [NATIVE, WETH, USDG, USDC, USDT0])
      expect(await setup().read([...recording(), deeper({ quoteToken: { address } })])).toBe(999)
  })

  it("ignores every other pool, however deep (synthetic)", async () => {
    const recorded = recording()[0]!
    for (const other of [
      deeper({ quoteToken: { address: OTHER } }),
      deeper({ baseToken: { address: OTHER }, quoteToken: { address: SENTRY } }),
      deeper({ baseToken: { address: OTHER } }),
      deeper({ chainId: "base" }),
    ])
      expect(await setup().read([other, recorded])).toBe(0.006516)
    expect(await setup().read([deeper({ quoteToken: { address: OTHER } })])).toBeNull()
  })

  it("takes no price without a positive number (synthetic)", async () => {
    for (const priceUsd of [undefined, null, "", "0", "-1", "abc"])
      expect(await setup().read([deeper({ priceUsd })])).toBeNull()
  })

  it("serves a price for 30 minutes, then none, and reports the outage once", async () => {
    const { read, report, advance } = setup()
    await read()
    advance(29 * 60_000)
    expect(await read(new Error("down"))).toBe(0.006516)
    advance(60_000)
    expect(await read()).toBeNull()
    advance(30 * 60_000)
    await read()
    await read()
    const reports = report.mock.calls.filter((c) => /SENTRY\/USD/.test(String(c[0])))
    expect(reports).toHaveLength(1)
  })

  it("refuses a body over 1 MB (synthetic padding)", async () => {
    const json = JSON.stringify(recording())
    const sized = (bytes: number) => json + " ".repeat(bytes - Buffer.byteLength(json))
    expect(await setup().read(sized(1024 * 1024))).toBe(0.006516)
    expect(await setup().read(sized(1024 * 1024 + 1))).toBeNull()
  })

  it("reads the price every 5 minutes", async () => {
    vi.useFakeTimers()
    const { prices, fetchFn } = setup()
    const calls = () =>
      fetchFn.mock.calls.filter((c) => String(c[0]).includes("dexscreener")).length
    const stop = prices.start()
    expect(calls()).toBe(1)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(calls()).toBe(2)
    stop()
    vi.useRealTimers()
  })
})
