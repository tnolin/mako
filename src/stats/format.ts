import { compact } from "../format"

/** A price or total in dollars: `$27.4M`, `$6.27M`, `$914K`, `$161`, `$0.0087`. */
export function dollars(n: number): string {
  const a = Math.abs(n)
  const sign = n < 0 ? "-" : ""
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(2)}B`
  if (a >= 999_500) return `${sign}$${(a / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`
  if (a >= 999.5) return `${sign}$${(a / 1e3).toFixed(a >= 99_950 ? 0 : 1)}K`
  if (a >= 1 || a === 0) return `${sign}$${Math.round(a)}`
  return `${sign}$${small(a)}`
}

/** Two digits past the leading zeros: 0.0087, 0.50, 0.00000012. */
const small = (n: number): string => n.toFixed(Math.min(Math.ceil(-Math.log10(n)) + 1, 14))

export function ether(n: number): string {
  const a = Math.abs(n)
  if (a >= 1000) return `${n < 0 ? "-" : ""}${compact(a)} ETH`
  if (a >= 10) return `${n.toFixed(1)} ETH`
  if (a >= 1) return `${n.toFixed(2)} ETH`
  if (a >= 0.001 || a === 0) return `${Number(n.toFixed(a === 0 ? 0 : 4))} ETH`
  return `${n < 0 ? "-" : ""}${small(a)} ETH`
}

/** `+175%`, `-27%`. */
export const signedPct = (ratio: number): string => {
  const p = Math.round(ratio * 100)
  return `${p < 0 ? "-" : "+"}${Math.abs(p).toLocaleString("en-US")}%`
}
