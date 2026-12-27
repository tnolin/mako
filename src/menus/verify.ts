import type { Bot, Context } from "grammy"
import { shortAddr, stateName } from "../nft/card"
import { findAddress } from "../platforms/telegram/ui"
import { commandOf } from "../upcoming"
import { namesOf, type VerifiedKind } from "../verified"
import type { BotDeps } from "./deps"
import { COPY } from "./nft"
import { isOperator } from "./upcoming"

async function setVerified(ctx: Context, deps: BotDeps, cmd: string, args: string) {
  const address = findAddress(args.trim())
  if (!address) return void (await ctx.reply(`Send /${cmd} <address>.`))
  const state = deps.nft?.()
  // Without the collections an NFT contract would be stored as a token.
  if (deps.nft && !state) return void (await ctx.reply(COPY.loading))
  const collection = state?.get(address)
  const kind: VerifiedKind = collection ? "nft" : "token"
  const names = await namesOf(deps.sql, deps.dex, kind, address)
  const name = collection ? stateName(collection, address) : (names.name ?? shortAddr(address))
  const what = `${name}: ${collection ? "collection" : "token"}`
  if (cmd === "verify") {
    const added = await deps.sql`
      insert into bot.verified (kind, address, name, ticker)
      values (${kind}, ${address}, ${names.name}, ${names.ticker})
      on conflict do nothing returning 1`
    // Verifying again saves a name that could not be read the first time.
    if (added.length === 0 && names.name !== null)
      await deps.sql`
        update bot.verified set name = ${names.name}, ticker = coalesce(${names.ticker}, ticker)
        where kind = ${kind} and address = ${address}`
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
