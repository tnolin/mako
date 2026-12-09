import type { Address, Hash, LaunchEvent, NftLaunchEvent, SwapEvent } from "@ink-indexer/events"
import { UNISWAP_V4_POOL_MANAGER } from "../../src/pool"
import { fixed, hash, launch, nftLaunch, swap } from "./events"

// The WIRED campaign and a buy in its pool, recorded on Ink mainnet: addresses, transactions, blocks, the pool and
// the Swap log's amounts are the chain's. Derived figures (price, market cap, the pool's two sides) are computed
// from the Swap log's sqrtPriceX96 and liquidity and from the launch range, ticks -887220 to 62160. The supply is
// constant: the token's totalSupply plus the collection's permanentSupply times the token's unit.

export const WETH: Address = "0x4200000000000000000000000000000000000006"
export const WIRED_TOKEN: Address = "0xc7d264d906b488ef6660005af5450c979f58006c"
export const WIRED_COLLECTION: Address = "0x7c701c0148e0e965065aa05e008ac9341e6efc6c"
export const WIRED_CREATOR: Address = "0xa9b425e86652fef1300bf6767f8291cd3b11d39b"
export const WIRED_POOL: Hash = "0x63a8a790907aa6e9e956c843a671f4221fe9c39ad383bd5690909ddfe0094bce"
/** The pool's sqrtPriceX96 after the buy. */
export const WIRED_SQRT_PRICE = 84380065848083779174691190464n

const LAUNCH_TX: Hash = "0xff4b03071a938444cfbffdc4271ac00393990272fd6f1eabc349ae0ac13b36e9"
const HOOK: Address = "0x2eebd90bf253a27961624762f73eee1409c52dcc"

/** The `launchpad.launch` row, stored with sub "token" next to the campaign's `nft.launch` on the same log. */
export const WIRED: LaunchEvent = fixed(() =>
  launch({
    launchpad: "chimera",
    token: WIRED_TOKEN,
    launchId: `0x${WIRED_TOKEN.slice(2).padStart(64, "0")}`,
    creator: WIRED_CREATOR,
    name: "WIRED",
    ticker: "WIRED",
    description: null,
    imageUrl: null,
    links: { telegram: null, twitter: null, website: null },
    hook: HOOK,
    quoteAsset: WETH,
    targetRaise: null,
    totalSupply: "999000000000000000000",
    startsInPool: true,
    poolId: WIRED_POOL,
    poolManager: UNISWAP_V4_POOL_MANAGER,
    customHook: false,
    hookModules: null,
    markets: null,
    txHash: LAUNCH_TX,
    logIndex: 27,
    blockNumber: "58346281",
    blockTimestamp: 1791844692,
  }),
)

/** The campaign's `nft.launch`, stored with sub "" on the log `WIRED` shares. */
export const WIRED_NFT_LAUNCH: NftLaunchEvent = fixed(() =>
  nftLaunch({
    contract: WIRED_COLLECTION,
    campaignId: "0",
    token: WIRED_TOKEN,
    tokenSymbol: "WIRED",
    tokenName: "WIRED",
    creator: WIRED_CREATOR,
    poolId: WIRED_POOL,
    txHash: LAUNCH_TX,
    logIndex: 27,
    blockNumber: "58346281",
    blockTimestamp: 1791844692,
  }),
)

/** The buy of 3.533588 WIRED for 2.8998 WETH (tx `0x34ec…f527`, Swap log 6) that sent no alert. */
export const WIRED_BUY: SwapEvent = fixed(() =>
  swap({
    launchpad: "chimera",
    token: WIRED_TOKEN,
    launchId: WIRED.launchId,
    txHash: "0x34ecfdbf5218d3fe1cfa16b49cd4f978c1fee3e33b57f7eb32194688164df527",
    logIndex: 6,
    blockNumber: "63334561",
    blockTimestamp: 1796832972,
    poolId: WIRED_POOL,
    poolManager: UNISWAP_V4_POOL_MANAGER,
    side: "buy",
    trader: "0xf70da97812cb96acdf810712aa562db8dfa3dbef",
    router: "0xa32b99005c135546033944e407c53b290b5e3582",
    tokenAmount: "3533588403376143687",
    quoteAmount: "2899802167724549050",
    quoteAsset: WETH,
    price: "881615967923395121",
    marketCap: "880734351955471726223",
    athMarketCap: "880734351955471726223",
    quoteLiquidity: "39930353644719133271",
    tokenLiquidity: "47556074589214063432",
    supply: "999000000000000000000",
  }),
)

let n = 0
/** `WIRED_BUY` with overrides, on a fresh transaction and log index. */
export function chimeraSwap(o: Partial<SwapEvent> = {}): SwapEvent {
  n++
  return { ...WIRED_BUY, txHash: hash(0xc1_0000 + n), logIndex: 100 + n, ...o }
}
