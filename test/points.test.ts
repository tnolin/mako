import type { LaunchEvent } from "@ink-indexer/events"
import { describe, expect, it } from "vitest"
import type { Card } from "../src/cards/card"
import { makeNftAlertCard, type NftAlertCard } from "../src/nft/card"
import { renderCard, renderNftAlert } from "../src/platforms/telegram/render"
import { pointsOf } from "../src/points"
import { CALAMARI_POOL_MANAGER } from "../src/pool"
import { makeCard } from "../src/rules/card"
import { launch, nftCollection } from "./helpers/events"
import { HKT } from "./helpers/hookit"
import { sentryLaunch } from "./helpers/sentrylauncher"

const EMOJI = '<tg-emoji emoji-id="6145509094271755747">🟣</tg-emoji>'
const HOOKIT_LINE = `<b>${EMOJI} <a href="https://www.hookit.fun/points">Earns Hookit Ink Points</a></b>`
const SENTRY_LINE = `<b>${EMOJI} <a href="https://www.sentry.trading/sentry-ink-points">Earns Sentry Ink Points</a></b>`

const v4 = sentryLaunch()
const v5 = sentryLaunch({ poolManager: CALAMARI_POOL_MANAGER })
const hookitPool = HKT
const hookitCurve = launch({ launchpad: "hookit", startsInPool: false, poolManager: null })
const inky = launch({ launchpad: "inkypump" })

const ALERTS = [
  ["new", "NEW TOKEN"],
  ["big", "BIG BUY"],
  ["pumping", "PUMPING"],
  ["mcap", "MCAP TARGET"],
  ["bonding", "BONDING 80%"],
  ["bonded", "BONDED"],
] as const

describe("points of a launch", () => {
  it.each([
    ["Sentry V4", v4, undefined],
    ["Sentry V5", v5, "sentry"],
    ["a Hookit pool token", hookitPool, "hookit"],
    ["a Hookit curve token", hookitCurve, "hookit"],
    ["a third launchpad", inky, undefined],
  ] as const)("%s", (_n, l: LaunchEvent, want) => {
    expect(pointsOf(l)).toBe(want)
    expect(makeCard("new", "NEW TOKEN", l, []).points).toBe(want)
  })

  it("compares the PoolManager without regard to case", () => {
    expect(
      pointsOf(sentryLaunch({ poolManager: CALAMARI_POOL_MANAGER.toUpperCase() as never })),
    ).toBe("sentry")
  })
})

describe("the points line", () => {
  const line = (l: LaunchEvent, alert: Card["alert"], title: string) =>
    renderCard(makeCard(alert, title, l, [["mcap", "$1K"]])).split("\n")

  it.each(ALERTS)("sits under the name line on %s, before the blank line", (alert, title) => {
    const out = line(v5, alert, title)
    expect(out.slice(2, 5)).toEqual([expect.stringContaining(" · Sentry"), SENTRY_LINE, ""])
    expect(line(hookitPool, alert, title)[3]).toBe(HOOKIT_LINE)
    expect(line(hookitCurve, alert, title)[3]).toBe(HOOKIT_LINE)
  })

  it.each(ALERTS)("is absent for Sentry V4 and a third launchpad on %s", (alert, title) => {
    for (const l of [v4, inky])
      expect(renderCard(makeCard(alert, title, l, []))).not.toContain("Points")
  })

  it("is absent on both sell alerts", () => {
    const sell = (l: LaunchEvent) => renderCard(makeCard("devsell", "DEV SELL", l, []))
    expect(sell(hookitPool)).not.toContain("Points")
    expect(sell(v5)).not.toContain("Points")
  })

  it("renders a card queued before the line existed without one", () => {
    const old = makeCard("new", "NEW TOKEN", hookitPool, [])
    delete old.points
    const html = renderCard(JSON.parse(JSON.stringify(old)))
    expect(html).not.toContain("Points")
    expect(html.split("\n")[3]).toBe("")
  })

  it("never lets a stored value pick the link", () => {
    const c = { ...makeCard("new", "NEW TOKEN", v4, []), points: "x" } as unknown as Card
    expect(renderCard(c)).not.toContain("Points")
  })
})

const PRIMORDIA = "0xcf485f69af7c7e797335279727263d1caade2134"
const WIRED = "0x7c701c0148e0e965065aa05e008ac9341e6efc6c"
const PRIM_LINE = `<b>${EMOJI} <a href="https://primordia.ink/app.html">Earns PRIM Ink Points</a></b>`
const WIRED_LINE = `<b>${EMOJI} <a href="https://www.wired.art/docs/ink-points.md">Earns WIRED Ink Points</a></b>`
const mixedCase = (a: string) => `0x${a.slice(2).toUpperCase()}` as `0x${string}`

describe("the points line on NFT alerts", () => {
  const sale = (contract: `0x${string}`) =>
    makeNftAlertCard("sale", "SOLD", nftCollection({ contract }), [["price", "1 ETH"]], {})

  it.each([
    ["Primordia", PRIMORDIA, PRIM_LINE],
    ["WIRED", WIRED, WIRED_LINE],
  ])("sits under the name line for %s, in any letter case", (_n, contract, want) => {
    for (const c of [contract as `0x${string}`, mixedCase(contract)])
      expect(renderNftAlert(sale(c)).split("\n").slice(2, 4)).toEqual([want, ""])
    // A collection with no OpenSea read yet is matched by the contract the rule passes.
    const bare = makeNftAlertCard("sweep", "SWEEP", null, [], { contract })
    expect(renderNftAlert(bare)).toContain(want)
  })

  it("is absent for another collection", () => {
    expect(renderNftAlert(sale("0x4d243f15743f6df7c832fcd5ee9a3e8453d47a4b"))).not.toContain(
      "Points",
    )
  })

  it("renders a card queued before the line existed without one", () => {
    const old: NftAlertCard = sale(WIRED)
    delete old.points
    expect(renderNftAlert(JSON.parse(JSON.stringify(old)))).not.toContain("Points")
  })
})
