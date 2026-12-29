import type { Ctx } from "./context"
import { nftsChart, overviewChart, platformChart, tokensChart } from "./market"
import { nftChart } from "./nft"
import { METRICS, type Metric, type StatWindow, type Target } from "./parse"
import { renderChart } from "./render"
import { type Built, tokenChart } from "./token"

/** A finished chart, or one sentence saying why there is none. */
export type Answer = { png: Buffer; caption: string; metrics: readonly Metric[] } | { text: string }

async function chartOf(
  ctx: Ctx,
  target: Target,
  metric: Metric,
  window: StatWindow,
): Promise<Built | { text: string }> {
  switch (target.kind) {
    case "overview":
      return overviewChart(ctx, window)
    case "tokens":
      return tokensChart(ctx, METRICS.tokens.includes(metric) ? metric : "volume", window)
    case "nfts":
      return nftsChart(ctx, METRICS.nfts.includes(metric) ? metric : "volume", window)
    case "platform":
      return platformChart(ctx, target.key, metric, window)
    case "token":
      return tokenChart(ctx, target.address, metric, window)
    case "nft":
      return nftChart(ctx, target.address, metric, window)
  }
}

export async function buildAnswer(
  ctx: Ctx,
  target: Target,
  metric: Metric,
  window: StatWindow,
): Promise<Answer> {
  const built = await chartOf(ctx, target, metric, window)
  if ("text" in built) return built
  return { png: await renderChart(built.chart), caption: built.caption, metrics: built.metrics }
}
