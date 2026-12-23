import type { Bot, Context } from "grammy"
import { clean } from "../format"
import { launchOf } from "../history"
import { shortAddr, stateName } from "../nft/card"
import { findAddress } from "../platforms/telegram/ui"
import { commandOf } from "../upcoming"
import type { VerifiedKind } from "../verified"
import type { BotDeps } from "./deps"
import { COPY } from "./nft"
import { isOperator } from "./upcoming"

/** The token's name from its launch, else from DexScreener, else the short address. */
async function tokenName(deps: BotDeps, ca: string): Promise<string> {
  const launch = await launchOf(deps.sql, ca)
  if (launch) return clean(launch.p.name, 64) || shortAddr(ca)
  const dex = await deps.dex?.lookup(ca)
  return dex && dex !== "unavailable" ? dex.name : shortAddr(ca)
}

async function setVerified(ctx: Context, deps: BotDeps, cmd: string, args: string) {
  const address = findAddress(args.trim())
  if (!address) return void (await ctx.reply(`Send /${cmd} <address>.`))
  const state = deps.nft?.()
  // Without the collections an NFT contract would be stored as a token.
  if (deps.nft && !state) return void (await ctx.reply(COPY.loading))
  const collection = state?.get(address)
  const kind: VerifiedKind = collection ? "nft" : "token"
  const name = collection ? stateName(collection, address) : await tokenName(deps, address)
  const what = `${name}: ${collection ? "collection" : "token"}`
  if (cmd === "verify") {
    const added = await deps.sql`
      insert into bot.verified (kind, address) values (${kind}, ${address})
      on conflict do nothing returning 1`
    return void (await ctx.reply(`${what}${added.length ? "" : " already"} verified.`))
  }
  // Both kinds: /live can store a collection before MAKO has loaded any of its events.
  const gone = await deps.sql`delete from bot.verified where address = ${address} returning 1`
  await ctx.reply(`${what} ${gone.length ? "no longer" : "was not"} verified.`)
}

export function registerVerify(bot: Bot, deps: BotDeps): void {
  bot.on("message:text", async (ctx, next) => {
    const c = commandOf(ctx.msg.text)
    if ((c?.cmd !== "verify" && c?.cmd !== "unverify") || !isOperator(deps, ctx)) return next()
    return setVerified(ctx, deps, c.cmd, c.args)
  })
}
