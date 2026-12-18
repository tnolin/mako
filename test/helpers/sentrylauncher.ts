import type { Address, LaunchEvent } from "@ink-indexer/events"
import { UNISWAP_V4_POOL_MANAGER } from "../../src/pool"
import { addr, hash, launch } from "./events"

/** The PoolManager of Sentry V5 pools. V4 pools use Uniswap's. */
export const CALAMARI_POOL_MANAGER: Address = "0x6e4723a612831afb9f5b2a5ae22723c37aab9560"

/** A hand-built Sentry V4 launch: it starts in pool hash(9) and has no bonding curve. */
export function sentryLaunch(o: Partial<LaunchEvent> = {}): LaunchEvent {
  return launch({
    launchpad: "sentrylauncher",
    targetRaise: null,
    startsInPool: true,
    poolId: hash(9),
    poolManager: UNISWAP_V4_POOL_MANAGER,
    customHook: false,
    ...o,
  })
}

/** `n` earlier Sentry launches by `creator`, on tokens from addr(from), alternating V4 and V5 (synthetic). */
export function sentryLaunches(
  n: number,
  creator: Address,
  from = 0x5_0000,
  o: Partial<LaunchEvent> = {},
): LaunchEvent[] {
  return Array.from({ length: n }, (_, i) =>
    sentryLaunch({
      creator,
      token: addr(from + i),
      ...(i % 2 ? { poolManager: CALAMARI_POOL_MANAGER } : {}),
      ...o,
    }),
  )
}
