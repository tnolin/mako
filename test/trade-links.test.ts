import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { Card } from "../src/cards/card"
import {
  DEXSCREENER,
  LAUNCHPADS,
  TokenLaunchpads,
  tradeTarget,
  withReferral,
} from "../src/launchpads"
import { createLinkServer } from "../src/links"
import { tokenKb } from "../src/menus/token"
import { alertKeyboard } from "../src/platforms/telegram/render"
import type { Upcoming } from "../src/upcoming"
import { liveButtons } from "../src/upcoming-live"

const CA = "0x5ab27c4e9d1f03b8a6e2c5d7f940b1a8c3d6e3c8"
const UNKNOWN = "0x1111111111111111111111111111111111111111"
const HYPERBLOOM = `https://www.hyb.ag/token/${CA}`
const ENV = { INKYPUMP_REF_CODE: "MAKO" }

const LAUNCHPAD_PAGE: Record<keyof typeof LAUNCHPADS, string> = {
  inkypump: `https://inkypump.com/ink/trade/${CA}?ref=MAKO`,
  inkfun: `https://ink.fun/token/57073/${CA}`,
  tsunami: `https://tsunami.trade/t/${CA}`,
  hookit: `https://www.hookit.fun/token/${CA}`,
  chimera: "https://www.chimeras.ink/",
  sentrylauncher: `https://www.sentry.trading/tokens?chain=ink&token=${CA}`,
}
/** Every Trade button of these opens the launchpad. */
const OWN = new Set(["inkypump", "inkfun"])

/** A launchpad key per token; `undefined` is a token with no launch event. */
let launchpad: string | undefined
const target = tradeTarget({ get: (ca) => (ca === CA ? launchpad : undefined) }, ENV)
const server = createLinkServer({
  target,
  join: () => "https://inkypump.com/ink",
  onClick: async () => {},
  log: () => {},
})
let base = ""
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(
  () =>
    new Promise<void>((r) => {
      server.closeAllConnections()
      server.close(() => r())
    }),
)

/** Where the redirect sends a button's URL. */
async function opens(url: string): Promise<string | null> {
  const res = await fetch(url, { redirect: "manual" })
  expect(res.status).toBe(302)
  return res.headers.get("location")
}

const card = (alert: Card["alert"], key: Card["launchpadKey"]): Card => ({
  alert,
  title: "T",
  ticker: "T",
  name: "T",
  launchpad: "L",
  launchpadKey: key,
  rows: [],
  links: [],
  token: CA,
  imageUrl: null,
})
const button = (c: Card, chatType: "private" | "supergroup") =>
  alertKeyboard(c, {
    linksBase: base,
    chatType,
    deliveryId: "3f2b8a2e-1c4d-4e5f-8a9b-0c1d2e3f4a5b",
  }).inline_keyboard[0]![0] as { text: string; url: string }

describe.each(Object.keys(LAUNCHPADS) as (keyof typeof LAUNCHPADS)[])("a %s token", (key) => {
  const elsewhere = OWN.has(key) ? LAUNCHPAD_PAGE[key] : HYPERBLOOM

  it.each(["private", "supergroup"] as const)(
    "opens the launchpad from NEW TOKEN (%s)",
    async (chatType) => {
      launchpad = key
      const b = button(card("new", key), chatType)
      expect(b.text).toBe("Trade")
      expect(await opens(b.url)).toBe(LAUNCHPAD_PAGE[key])
    },
  )

  it.each(["bonding", "pumping", "bonded", "devsell", "big"] as const)(
    "has the other rows' link on a %s card",
    async (alert) => {
      launchpad = key
      expect(await opens(button(card(alert, key), "private").url)).toBe(elsewhere)
    },
  )

  it("opens the launchpad from the go-live card's Token button", async () => {
    launchpad = key
    const token = liveButtons(
      { linksBase: base },
      { slug: "s", token: CA, nft: null, xUrl: "https://x.com/s", website: null } as Upcoming,
      { dm: true, watching: false, openseaSlug: null },
    )[0]!.find((b) => b.text === "Token")!
    expect(await opens(token.url!)).toBe(LAUNCHPAD_PAGE[key])
  })

  it("has the other rows' link on a lookup card and on a button without the mark", async () => {
    launchpad = key
    const lookup = tokenKb({ linksBase: base }, CA, { dm: true, watching: false })[0]![0] as {
      text: string
      url: string
    }
    expect(lookup.text).toBe("Trade")
    expect(await opens(lookup.url)).toBe(elsewhere)
    expect(await opens(`${base}/t/${CA}`)).toBe(elsewhere)
  })
})

describe("a token with no launch event", () => {
  it("has a Chart button that opens HyperBloom", async () => {
    launchpad = undefined
    const b = button(card("pumping", DEXSCREENER), "private")
    expect(b.text).toBe("Chart")
    expect(await opens(b.url)).toBe(HYPERBLOOM)
    const lookup = tokenKb({ linksBase: base }, CA, { dm: true, watching: false }, "Chart")
    expect(await opens((lookup[0]![0] as { url: string }).url)).toBe(HYPERBLOOM)
  })

  it("opens HyperBloom for an unknown address, marked or not", async () => {
    launchpad = undefined
    const page = `https://www.hyb.ag/token/${UNKNOWN}`
    expect(await opens(`${base}/t/${UNKNOWN}`)).toBe(page)
    expect(await opens(`${base}/t/${UNKNOWN}?new=1`)).toBe(page)
  })

  it("an unsupported launchpad key opens HyperBloom without the mark", () => {
    expect(tradeTarget(new TokenLaunchpads([[CA, "nope"]]), ENV)(CA)).toBe(HYPERBLOOM)
  })
})

it.each([
  "?new",
  "?new=",
  "?new=0",
  "?new=1&new=2",
  "?new=https://evil.example",
  "?new=//evil.example&d=x",
  "?new=%00%ff%",
  "?new=1&url=https://evil.example",
])("a changed or repeated mark (%s) still opens the launchpad", async (query) => {
  launchpad = "hookit"
  expect(await opens(`${base}/t/${CA}${query}`)).toBe(LAUNCHPAD_PAGE.hookit)
})

it("a misspelled mark counts as none", async () => {
  launchpad = "hookit"
  expect(await opens(`${base}/t/${CA}?News=1&NEW=1`)).toBe(HYPERBLOOM)
})

describe("the HyperBloom referral code", () => {
  const env = { INKYPUMP_REF_CODE: "MAKO", HYPERBLOOM_REF_CODE: "test code&x" }
  const tagged = `${HYPERBLOOM}?ref=test+code%26x`
  const open = (key: string | undefined, newToken?: boolean) =>
    tradeTarget(new TokenLaunchpads(key ? [[CA, key]] : []), env)(CA, newToken)

  it("is on every Trade and Chart redirect that opens HyperBloom", () => {
    for (const key of [undefined, "tsunami", "hookit", "chimera", "sentrylauncher", "nope"]) {
      expect(open(key)).toBe(tagged)
    }
  })

  it("leaves launchpad links as they are", () => {
    expect(open("inkypump")).toBe(LAUNCHPAD_PAGE.inkypump)
    expect(open("inkfun")).toBe(LAUNCHPAD_PAGE.inkfun)
    expect(open("hookit", true)).toBe(LAUNCHPAD_PAGE.hookit)
  })

  it.each([{}, { HYPERBLOOM_REF_CODE: "" }])("is left out when not set (%o)", (unset) => {
    expect(tradeTarget(new TokenLaunchpads(), unset)(CA)).toBe(HYPERBLOOM)
  })

  it("is added to HyperBloom links in announcements, and not to its other hosts", () => {
    expect(withReferral(HYPERBLOOM, env)).toBe(tagged)
    expect(withReferral("https://hyb.ag/", env)).toBe("https://hyb.ag/?ref=test+code%26x")
    expect(withReferral(HYPERBLOOM, {})).toBe(HYPERBLOOM)
    const docs = "https://docs.hyperbloom.xyz/api-reference/token-check"
    expect(withReferral(docs, env)).toBe(docs)
  })
})
