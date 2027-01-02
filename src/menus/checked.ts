import { dangerVerdicts, type TokenAnswer } from "../token-check"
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
  send: (dangerous: Map<string, string>, answers: Map<string, TokenAnswer>) => Promise<unknown>,
): Promise<void> {
  const answers = new Map<string, TokenAnswer>()
  const verified = new Set(deps.checkToken ? await verifiedAddresses(deps.sql, "token") : [])
  const found = dangerVerdicts(
    deps.checkToken,
    tokens.filter((t) => !verified.has(t)),
    undefined,
    answers,
  )
  if (found instanceof Map) {
    await send(found, answers)
    return
  }
  void found
    .then((dangerous) => send(dangerous, answers))
    .catch((err) => {
      deps.log("error", "bot handler failed", { error: String(err) })
      deps.report(err)
    })
}
