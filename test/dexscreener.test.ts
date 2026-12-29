import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import { createDexScreener } from "../src/dexscreener"
import { dexFixture, fakeDex, type Raw } from "./helpers/dex"

const INKU = "0x2473fbb6c037948f3d02ca65d6308d97fad826a1"
const BERT = "0x62c99fac20b33b5423fdf9226179e973a8353e36"
const WETH = "0x4200000000000000000000000000000000000006"
const NATIVE = "0x0000000000000000000000000000000000000000"

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
/** A client whose every request gets `answer`, with a clock the test moves. */
function client(answer: (url: string) => Response | Promise<Response>) {
  const fetch = vi.fn(async (url: string | URL | Request) => answer(String(url)))
  const clock = { t: 1_000_000 }
  const dex = createDexScreener({ fetch: fetch as typeof globalThis.fetch, now: () => clock.t })
  return { dex, fetch, clock }
}

describe("lookup", () => {
  it("reads INKU, which has no image", async () => {
    const { dex, fetch } = client(() => json(dexFixture("inku")))
    expect(await dex.lookup(INKU)).toEqual({
      address: INKU,
      name: "Inku Le Cat",
      ticker: "INKU",
      pool: "0x3f3581f9e9cb7480cc335309481d7edaa20f3320847a52875bfe51bf111dee8a",
      priceUsd: 0.0006143,
      mcap: 608155,
      liquidity: 377934.57,
      volume24h: 1197666.7,
      volume1h: 80574.58,
      trades24h: { buys: 3599, sells: 2597 },
      trades1h: { buys: 434, sells: 377 },
      change5m: -3.13,
      poolCreatedAt: 1797623051,
      imageUrl: null,
      links: [],
    })
    expect(fetch.mock.calls[0]![0]).toBe(`https://api.dexscreener.com/tokens/v1/ink/${INKU}`)
  })

  it("reads BERT's image and links", async () => {
    const t = await client(() => json(dexFixture("bert"))).dex.lookup(BERT)
    expect(t).toMatchObject({ ticker: "BERT", mcap: 517246 })
    const got = t as Exclude<typeof t, string | null>
    expect(got.imageUrl).toMatch(/^https:\/\/cdn\.dexscreener\.com\/cms\/images\//)
    expect(got.links).toEqual([
      { label: "X", url: "https://x.com/BertOnInk" },
      { label: "Telegram", url: "https://t.me/BertOnInk" },
      { label: "Website", url: "https://www.bertonink.com/" },
    ])
  })

  it("returns null for an unknown address", async () => {
    const { dex } = client(() => json(dexFixture("unknown")))
    expect(await dex.lookup(INKU)).toBeNull()
  })

  it("leaves missing values null", async () => {
    const [raw] = dexFixture("no-liquidity") as { baseToken: { address: string } }[]
    const t = await client(() => json([raw])).dex.lookup(raw!.baseToken.address.toLowerCase())
    expect(t).toMatchObject({ liquidity: null, volume24h: null, volume1h: null, change5m: null })
  })

  it("does not find a token returned only as the quote side", async () => {
    const { dex } = client(() => json(dexFixture("inku")))
    expect(await dex.lookup(WETH)).toBeNull()
  })

  it("keeps a result and an empty result for 30 seconds", async () => {
    for (const name of ["inku", "unknown"] as const) {
      const { dex, fetch, clock } = client(() => json(dexFixture(name)))
      await dex.lookup(INKU)
      clock.t += 29_999
      await dex.lookup(INKU)
      expect(fetch).toHaveBeenCalledTimes(1)
      clock.t += 1
      await dex.lookup(INKU)
      expect(fetch).toHaveBeenCalledTimes(2)
    }
  })

  it("is unavailable on a timeout, HTTP 429, an oversized body and broken JSON (synthetic)", async () => {
    const big = `[${" ".repeat(1024 * 1024)}]`
    for (const answer of [
      () => Promise.reject(new DOMException("timed out", "TimeoutError")),
      () => json([], 429),
      () => new Response(big),
      () => new Response("[{"),
      () => json({ message: "no" }),
    ]) {
      expect(await client(answer).dex.lookup(INKU)).toBe("unavailable")
    }
  })

  it("gives the request 3 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout")
    await client(() => json([])).dex.lookup(INKU)
    expect(timeout).toHaveBeenCalledWith(3000)
    timeout.mockRestore()
  })

  it("cleans hostile names and drops unsafe links and images (synthetic)", async () => {
    const [raw] = structuredClone(dexFixture("bert")) as Raw[]
    raw!.baseToken.name = `‮<b>evil</b>\n${"x".repeat(500)}`
    raw!.baseToken.symbol = { toString: 1 }
    raw!.info = {
      imageUrl: "javascript:alert(1)",
      websites: [{ url: "file:///etc/passwd" }],
      socials: [{ type: "twitter", url: "data:text/html,x" }, null, { type: "telegram" }],
    }
    raw!.marketCap = "1e99"
    raw!.fdv = -5
    raw!.liquidity = { usd: Number.MAX_VALUE * 2 }
    raw!.pairAddress = "<script>"
    const t = await client(() => json([raw])).dex.lookup(BERT)
    // A pool id that is not one makes the entry unusable.
    expect(t).toBeNull()
    raw!.pairAddress = "0xbe5f0cdf57fc2f9186a3187e59dedb1b7a02476b"
    const ok = await client(() => json([raw])).dex.lookup(BERT)
    expect(ok).toMatchObject({
      ticker: "?",
      mcap: null,
      liquidity: null,
      imageUrl: null,
      links: [],
    })
    const name = (ok as { name: string }).name
    expect([...name]).toHaveLength(64)
    expect(name).not.toMatch(/[‮\n]/)
  })

  it("uses fdv when the market cap is missing (synthetic)", async () => {
    const [raw] = structuredClone(dexFixture("inku")) as Raw[]
    delete raw!.marketCap
    raw!.fdv = 123
    expect(await client(() => json([raw])).dex.lookup(INKU)).toMatchObject({ mcap: 123 })
  })

  it("refuses the 21st request in a minute, across address and name lookups", async () => {
    const { dex, fetch, clock } = client(() => json([]))
    for (let i = 0; i < 19; i++) await dex.lookup(`0x${String(i).padStart(40, "0")}`)
    await dex.search("inku")
    expect(await dex.lookup(INKU)).toBe("unavailable")
    expect(await dex.search("bert")).toBe("unavailable")
    expect(fetch).toHaveBeenCalledTimes(20)
    clock.t += 60_000
    expect(await dex.lookup(INKU)).toBeNull()
  })
})

describe("search", () => {
  it("returns one entry per Ink token, its volume summed over its pools", async () => {
    const { dex, fetch } = client(() => json(dexFixture("search-inku")))
    const hits = await dex.search("INKU")
    if (hits === "unavailable") throw new Error("unavailable")
    expect(fetch.mock.calls[0]![0]).toBe("https://api.dexscreener.com/latest/dex/search?q=INKU")
    expect(new Set(hits.map((h) => h.address)).size).toBe(hits.length)
    const inku = hits.find((h) => h.address === INKU)!
    // The deepest of its pools supplies the figures.
    expect(inku.liquidity).toBe(377934.57)
    expect(inku.volume24h).toBeCloseTo(
      1197666.7 + 129.29 + 4569.42 + 151.5 + 432.13 + 17.41 + 56.9 + 5321.03,
    )
    // Solana, BSC and Elysium pools are left out.
    expect(hits.every((h) => /^0x[0-9a-f]{40}$/.test(h.address))).toBe(true)
    const raw = dexFixture("search-inku") as {
      pairs: { chainId: string; baseToken: { address: string } }[]
    }
    const ink = new Set(
      raw.pairs.filter((p) => p.chainId === "ink").map((p) => p.baseToken.address.toLowerCase()),
    )
    expect(hits).toHaveLength(ink.size)
  })
})

describe("batches and pool lists", () => {
  it("asks for 30 addresses at once and refuses more", async () => {
    const all = readFileSync(
      new URL("./fixtures/dexscreener/batch-31-addresses.txt", import.meta.url),
      "utf8",
    )
      .trim()
      .split("\n")
    const { dex, fetch } = client(() => json(dexFixture("batch-30")))
    const got = await dex.tokens(all.slice(0, 30))
    expect(got.length).toBeGreaterThan(20)
    expect(fetch.mock.calls[0]![0]).toBe(
      `https://api.dexscreener.com/tokens/v1/ink/${all.slice(0, 30).join(",")}`,
    )
    await expect(dex.tokens(all)).rejects.toThrow("30")
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("throws on a failed batch or pool list, and does not count them as lookups", async () => {
    const { dex } = client(() => json([], 500))
    await expect(dex.tokens([INKU])).rejects.toThrow("500")
    await expect(dex.pairedWith(WETH)).rejects.toThrow("500")
    const ok = client(() => json([]))
    for (let i = 0; i < 30; i++) await ok.dex.tokens([INKU])
    expect(await ok.dex.lookup(INKU)).toBeNull()
  })

  it("returns the other token of each pool", async () => {
    const fake = fakeDex({ pairs: { [WETH]: "pairs-weth", [NATIVE]: "pairs-eth" } })
    const weth = await fake.dex.pairedWith(WETH)
    const eth = await fake.dex.pairedWith(NATIVE)
    expect(weth).toContain(INKU)
    expect(weth).toContain(BERT)
    expect(weth).not.toContain(WETH)
    expect(weth).toContain(NATIVE)
    expect(eth).toContain("0xbdd45b0a4b2bc585e43306a70d2e2bcc840da890")
    expect(eth).not.toContain(NATIVE)
  })
})
