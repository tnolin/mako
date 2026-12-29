import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import {
  LAUNCHPADS,
  type Launchpad,
  launchpadNames,
  referralLink,
  TokenLaunchpads,
  tradeLink,
  tradeTarget,
} from "../src/launchpads"

const CA = "0x5ab27c4e9d1f03b8a6e2c5d7f940b1a8c3d6e3c8"

it("builds trade links with and without a referral code", () => {
  expect(tradeLink("inkypump", CA, { INKYPUMP_REF_CODE: "MAKO" })).toBe(
    `https://inkypump.com/ink/trade/${CA}?ref=MAKO`,
  )
  expect(tradeLink("inkypump", CA, {})).toBe(`https://inkypump.com/ink/trade/${CA}`)
})

it("builds the referral join link, or the launchpad home without a code", () => {
  expect(referralLink("inkypump", { INKYPUMP_REF_CODE: "MAKO" })).toBe(
    "https://inkypump.com/ink/join/MAKO",
  )
  expect(referralLink("inkypump", {})).toBe("https://inkypump.com/ink")
})

it("falls back to the first launchpad for an unknown key", () => {
  expect(tradeLink("nope", CA, {})).toBe(`https://inkypump.com/ink/trade/${CA}`)
})

it("ink.fun trade link is the plain token page", () => {
  expect(tradeLink("inkfun", CA, {})).toBe(`https://ink.fun/token/57073/${CA}`)
  expect(tradeLink("inkfun", CA, { INKYPUMP_REF_CODE: "MAKO" })).toBe(
    `https://ink.fun/token/57073/${CA}`,
  )
})

it("ink.fun links to its home page for the launchpad link", () => {
  expect(referralLink("inkfun", {})).toBe("https://ink.fun")
})

it("tradeTarget routes an ink.fun token to ink.fun", () => {
  const lps = new TokenLaunchpads([[CA, "inkfun"]])
  expect(tradeTarget(lps, { INKYPUMP_REF_CODE: "MAKO" })(CA, true)).toBe(
    `https://ink.fun/token/57073/${CA}`,
  )
})

it("tradeTarget sends a token it doesn't know to HyperBloom", () => {
  expect(tradeTarget(new TokenLaunchpads(), { INKYPUMP_REF_CODE: "MAKO" })(CA)).toBe(
    `https://www.hyb.ag/token/${CA}`,
  )
})

it("names every launchpad from config", () => {
  expect(launchpadNames()).toBe("InkyPump, ink.fun, Tsunami, Hookit, Chimera or Sentry")
})

it("Tsunami trade link is the plain token page", () => {
  expect(tradeLink("tsunami", CA, {})).toBe(`https://tsunami.trade/t/${CA}`)
  expect(tradeLink("tsunami", CA, { INKYPUMP_REF_CODE: "MAKO" })).toBe(
    `https://tsunami.trade/t/${CA}`,
  )
})

it("Tsunami links to its home page for the launchpad link", () => {
  expect(referralLink("tsunami", { INKYPUMP_REF_CODE: "MAKO" })).toBe("https://tsunami.trade")
})

it("tradeTarget routes a Tsunami token to Tsunami from NEW TOKEN", () => {
  const lps = new TokenLaunchpads([[CA, "tsunami"]])
  expect(tradeTarget(lps, { INKYPUMP_REF_CODE: "MAKO" })(CA, true)).toBe(
    `https://tsunami.trade/t/${CA}`,
  )
})

it("Hookit trade link is the plain token page", () => {
  expect(tradeLink("hookit", CA, {})).toBe(`https://www.hookit.fun/token/${CA}`)
  expect(tradeLink("hookit", CA, { INKYPUMP_REF_CODE: "MAKO" })).toBe(
    `https://www.hookit.fun/token/${CA}`,
  )
})

it("Hookit links to its home page for the launchpad link", () => {
  expect(referralLink("hookit", { INKYPUMP_REF_CODE: "MAKO" })).toBe("https://www.hookit.fun")
})

it("tradeTarget routes a Hookit token to Hookit from NEW TOKEN", () => {
  const lps = new TokenLaunchpads([[CA, "hookit"]])
  expect(tradeTarget(lps, { INKYPUMP_REF_CODE: "MAKO" })(CA, true)).toBe(
    `https://www.hookit.fun/token/${CA}`,
  )
})

const WIRED_TOKEN = "0xc7d264d906b488ef6660005af5450c979f58006c"

it("Chimera trade link is the home page for every token", () => {
  const home = "https://www.chimeras.ink/"
  expect(tradeLink("chimera", WIRED_TOKEN, {})).toBe(home)
  expect(tradeLink("chimera", WIRED_TOKEN, { INKYPUMP_REF_CODE: "MAKO" })).toBe(home)
  expect(tradeLink("chimera", CA, {})).toBe(home)
})

it("tradeTarget routes a Chimera token to Chimera from NEW TOKEN", () => {
  const lps = new TokenLaunchpads([[WIRED_TOKEN, "chimera"]])
  expect(tradeTarget(lps, {})(WIRED_TOKEN, true)).toBe("https://www.chimeras.ink/")
})

it("Chimera has no referral program", () => {
  expect(LAUNCHPADS.chimera.refParam).toBeNull()
  expect(LAUNCHPADS.chimera.refEnv).toBeNull()
})

it("the README lists Hookit", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  expect(readme.split("\n")).toContain(
    "- **Hookit:** tokens launched on Hookit.fun, the Uniswap v4 launchpad with programmable hook combinations.",
  )
})

it("the README lists NFTX and the new alert lines", () => {
  const lines = readFileSync(new URL("../README.md", import.meta.url), "utf8").split("\n")
  expect(lines).toContain(
    "- **NFTX:** collections with an NFTX market on Ink: pool price, sales, listings and auctions. View and Buy buttons open NFTX for these.",
  )
  expect(lines).toContain(
    "- **Chimera:** new Chimera-404 collections, and trades of each collection's token from launch. Trade buttons open HyperBloom.",
  )
  const row = (name: string) => lines.find((l) => l.startsWith(`| ${name} |`)) ?? ""
  expect(row("NEW TOKEN")).toContain(" Chimera launches are announced by NEW COLLECTION instead. |")
  expect(row("PUMPING")).toContain("from launch for Hookit, Chimera and Sentry tokens")
  expect(row("BIG BUY / BIG SELL")).toContain("from launch for Hookit, Chimera and Sentry tokens")
  for (const l of [
    "| UPCOMING MINT | A new mint or NFTX auction is scheduled. |",
    "| MINT STARTING | A mint's public stage opens, or an NFTX auction starts. |",
    "| MINTED | A watched collection's total mints passes your chosen threshold (for example, 50% is 50 of 100 mints), or a watched auction's minimum bid rises 25% or more. |",
    "| SOLD OUT | A collection mints out completely, or an NFTX auction ends. |",
    "| NEW COLLECTION | A collection launches on Chimera or opens on NFTX. |",
    "| REMINDERS | A message 15 minutes before each mint stage, and 1 hour before an auction you follow ends. |",
    "- **Remind me:** Available for an NFT's upcoming mint stages and NFTX auctions. Select Remind me to get a notification 15 minutes before each mint stage, or 1 hour before an auction ends, without adding the collection to your watchlist.",
  ])
    expect(lines).toContain(l)
})

it("Sentry trade link is the token page on Ink, with no referral code", () => {
  const page = `https://www.sentry.trading/tokens?chain=ink&token=${CA}`
  expect(tradeLink("sentrylauncher", CA, {})).toBe(page)
  expect(tradeLink("sentrylauncher", CA, { INKYPUMP_REF_CODE: "MAKO" })).toBe(page)
  expect(LAUNCHPADS.sentrylauncher.refParam).toBeNull()
  expect(LAUNCHPADS.sentrylauncher.refEnv).toBeNull()
})

it("Sentry links to its home page for the launchpad link", () => {
  expect(referralLink("sentrylauncher", {})).toBe("https://www.sentry.trading")
})

it("tradeTarget routes a Sentry token to Sentry from NEW TOKEN", () => {
  const lps = new TokenLaunchpads([[CA, "sentrylauncher"]])
  expect(tradeTarget(lps, {})(CA, true)).toBe(
    `https://www.sentry.trading/tokens?chain=ink&token=${CA}`,
  )
})

it("the README lists Sentry and its NEW TOKEN rule", () => {
  const lines = readFileSync(new URL("../README.md", import.meta.url), "utf8").split("\n")
  expect(lines).toContain(
    "- **Sentry:** tokens launched on Sentry (V4 and V5), against ETH or a tokenized stock, and their trades from launch.",
  )
  expect(lines.find((l) => l.startsWith("| NEW TOKEN |"))).toContain(
    "A Sentry token is not announced when its creator has 10 or more earlier Sentry launches.",
  )
})

const two: Record<string, Launchpad> = {
  ...LAUNCHPADS,
  otherpad: {
    name: "Otherpad",
    tradeUrl: (ca) => `https://otherpad.example/${ca}`,
    refParam: "r",
    refEnv: "OTHERPAD_REF_CODE",
    referralUrl: () => "https://otherpad.example",
  },
}

it("trade link uses the token's launchpad", () => {
  const lps = new TokenLaunchpads([[CA, "otherpad"]])
  expect(tradeLink(lps.get(CA) ?? "inkypump", CA, { OTHERPAD_REF_CODE: "M" }, two)).toBe(
    `https://otherpad.example/${CA}?r=M`,
  )
  const other = "0x1111111111111111111111111111111111111111"
  lps.set(other, "inkypump")
  expect(lps.get(other)).toBe("inkypump")
})

it("unknown token falls back to InkyPump", () => {
  const lps = new TokenLaunchpads()
  expect(lps.get(CA)).toBeUndefined()
  expect(tradeLink(lps.get(CA) ?? "inkypump", CA, {}, two)).toBe(
    `https://inkypump.com/ink/trade/${CA}`,
  )
})

it("names launchpads from config only", () => {
  expect(launchpadNames(two)).toBe(
    "InkyPump, ink.fun, Tsunami, Hookit, Chimera, Sentry or Otherpad",
  )
})
