/**
 * Token addresses flagged for a confirmed contract fault, in lowercase, with the HTML every card for them carries
 * above its rows (ADR 0039). Matched by address only: any token can copy a ticker.
 */
const WARNINGS = new Map([
  [
    "0x48041f42f403dbb5def3da39f03f444fdf89c3b2",
    "🚨 <b>WARNING:</b> this contract has a hidden backdoor. The deployer can take tokens from any wallet without approval and has used it on holders.",
  ],
])

/** The warning for a flagged address, else null. */
export const warningOf = (address: string): string | null =>
  WARNINGS.get(address.toLowerCase()) ?? null

/** The warning after the blank line that sets it off from a card's header; the rows bring their own. */
export function warningLines(address: string): string[] {
  const warning = warningOf(address)
  return warning ? ["", warning] : []
}
