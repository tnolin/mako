import type { Bot, Context } from "grammy"
import { commandOf } from "../upcoming"
import type { BotDeps } from "./deps"
import { isOperator } from "./upcoming"

const USAGE =
  "Send /kol add <@handle> <address> [more addresses]\nor /kol remove <address|@handle>."
const HANDLE = /^@([A-Za-z0-9_]{1,15})$/
const ADDRESS = /^0x[0-9a-fA-F]{40}$/

const wallets = (n: number) => `${n} wallet${n === 1 ? "" : "s"}`

async function add(ctx: Context, deps: BotDeps, handle: string, addresses: string[]) {
  const unique = [...new Set(addresses.map((a) => a.toLowerCase()))]
  await deps.sql`
    insert into bot.known_wallets ${deps.sql(unique.map((address) => ({ address, x_handle: handle })))}
    on conflict (address) do update set x_handle = excluded.x_handle, added_at = now()`
  // X handles ignore letter case.
  const [r] = await deps.sql<{ n: number }[]>`
    select count(*)::int as n from bot.known_wallets where lower(x_handle) = lower(${handle})`
  await ctx.reply(`@${handle}: ${wallets(r!.n)}.`)
}

async function removeWallet(ctx: Context, deps: BotDeps, address: string) {
  const [gone] = await deps.sql<{ x_handle: string }[]>`
    delete from bot.known_wallets where address = ${address.toLowerCase()} returning x_handle`
  await ctx.reply(gone ? `Removed 1 wallet of @${gone.x_handle}.` : "That wallet has no handle.")
}

async function removeHandle(ctx: Context, deps: BotDeps, handle: string) {
  const gone = await deps.sql`
    delete from bot.known_wallets where lower(x_handle) = lower(${handle}) returning 1`
  await ctx.reply(
    gone.length ? `Removed ${wallets(gone.length)} of @${handle}.` : `@${handle} has no wallets.`,
  )
}

async function kol(ctx: Context, deps: BotDeps, args: string) {
  const [sub, target = "", ...rest] = args.trim().split(/\s+/)
  const handle = HANDLE.exec(target)?.[1]
  if (sub === "add" && handle && rest.length && rest.every((a) => ADDRESS.test(a)))
    return add(ctx, deps, handle, rest)
  if (sub === "remove" && !rest.length) {
    if (handle) return removeHandle(ctx, deps, handle)
    if (ADDRESS.test(target)) return removeWallet(ctx, deps, target)
  }
  await ctx.reply(USAGE)
}

export function registerKol(bot: Bot, deps: BotDeps): void {
  bot.on("message:text", async (ctx, next) => {
    const c = commandOf(ctx.msg.text)
    if (c?.cmd !== "kol" || !isOperator(deps, ctx)) return next()
    return kol(ctx, deps, c.args)
  })
}
