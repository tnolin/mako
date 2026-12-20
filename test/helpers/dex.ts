import { readFileSync } from "node:fs"
import { vi } from "vitest"
import { createDexScreener } from "../../src/dexscreener"

/** A response recorded from api.dexscreener.com. */
export const dexFixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../fixtures/dexscreener/${name}.json`, import.meta.url), "utf8"))

// biome-ignore lint/suspicious/noExplicitAny: recorded responses are untyped JSON
export type Raw = Record<string, any>

/**
 * A DexScreener client over recorded responses. `tokens` holds the pool entry each address answers with, `search`
 * the fixture a query gets and `pairs` the fixture a pool list gets. `down` makes every request fail.
 */
export function fakeDex(
  o: { tokens?: Raw[]; search?: Record<string, string>; pairs?: Record<string, string> } = {},
) {
  const state = { tokens: o.tokens ?? [], down: false, pairsDown: false, t: Date.now() }
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input))
    const path = url.pathname
    const isPairs = path.startsWith("/token-pairs/")
    if (state.down || (isPairs && state.pairsDown)) return new Response("", { status: 503 })
    if (path === "/latest/dex/search") {
      const name = o.search?.[url.searchParams.get("q")!.toLowerCase()]
      return Response.json(name ? dexFixture(name) : { pairs: [] })
    }
    const last = path.split("/").at(-1)!
    if (isPairs) return Response.json(o.pairs?.[last] ? dexFixture(o.pairs[last]) : [])
    const wanted = last.split(",")
    return Response.json(
      state.tokens.filter((p) => wanted.includes(p.baseToken.address.toLowerCase())),
    )
  })
  const dex = createDexScreener({ fetch: fetch as typeof globalThis.fetch, now: () => state.t })
  return { dex, fetch, state }
}
