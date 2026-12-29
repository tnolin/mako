import { dangerVerdicts } from "../token-check"
import { verifiedAddresses } from "../verified"
import type { BotDeps } from "./deps"

/**
 * Runs `send` with the verdicts of the dangerous tokens. Verified tokens are not checked. With every answer in
 * memory it runs at once. Otherwise it runs when they arrive, after the handler has returned: updates are handled
 * one at a time, and waiting inside the handler would delay all the others.
 */
export async function whenChecked(
  deps: BotDeps,
  tokens: string[],
  send: (dangerous: Map<string, string>) => Promise<unknown>,
): Promise<void> {
  const verified = new Set(deps.checkToken ? await verifiedAddresses(deps.sql, "token") : [])
  const found = dangerVerdicts(
    deps.checkToken,
    tokens.filter((t) => !verified.has(t)),
  )
  if (found instanceof Map) {
    await send(found)
    return
  }
  void found.then(send).catch((err) => {
    deps.log("error", "bot handler failed", { error: String(err) })
    deps.report(err)
  })
}
