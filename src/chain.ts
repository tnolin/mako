import { DEFAULT_RPC } from "./rpc"

/** What an address is, read over RPC. A DN404 pair names its other half. */
export type Inspected =
  | { kind: "none" }
  | { kind: "other" }
  | { kind: "nft"; name: string; symbol: string; token: string | null }
  | { kind: "token"; name: string; symbol: string; nft: string | null }

export type ChainReader = { inspect(address: string): Promise<Inspected> }

const SELECTOR = {
  name: "0x06fdde03",
  symbol: "0x95d89b41",
  decimals: "0x313ce567",
  // supportsInterface(0x80ac58cd): ERC-721
  erc721: `0x01ffc9a7${"80ac58cd".padEnd(64, "0")}`,
  // DN404: the token names its NFT, and the NFT its token.
  mirrorERC721: "0x4ef41efc",
  baseERC20: "0x97e5311c",
}

/** A string return value (ABI `string`), or "" when the data is not one. */
function decodeString(hex: string): string {
  try {
    const b = Buffer.from(hex.slice(2), "hex")
    const offset = Number(BigInt(`0x${b.subarray(0, 32).toString("hex")}`))
    const len = Number(BigInt(`0x${b.subarray(offset, offset + 32).toString("hex")}`))
    return len > 0 && len <= 256 ? b.subarray(offset + 32, offset + 32 + len).toString("utf8") : ""
  } catch {
    return ""
  }
}

const ZERO = "0x0000000000000000000000000000000000000000"
function decodeAddress(hex: string | null): string | null {
  if (!hex || hex.length !== 66) return null
  const a = `0x${hex.slice(26)}`.toLowerCase()
  return a === ZERO ? null : a
}

/** Reads contract code and a few view functions over JSON-RPC, 5 s each. Every failed call reads as no answer. */
export function rpcChainReader(
  url: string = DEFAULT_RPC,
  fetchFn: typeof fetch = fetch,
): ChainReader {
  const rpc = async (method: string, params: unknown[]): Promise<string | null> => {
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(5000),
      })
      const j = (await res.json()) as { result?: string; error?: unknown }
      return j.error || typeof j.result !== "string" ? null : j.result
    } catch {
      return null
    }
  }
  const call = (to: string, data: string) => rpc("eth_call", [{ to, data }, "latest"])
  return {
    async inspect(address) {
      const code = await rpc("eth_getCode", [address, "latest"])
      if (code === null) throw new Error("chain read failed")
      if (code === "0x") return { kind: "none" }
      const [is721, decimals] = await Promise.all([
        call(address, SELECTOR.erc721),
        call(address, SELECTOR.decimals),
      ])
      // A token without ERC-165 answers "0x" or reverts.
      const isNft = is721 !== null && is721 !== "0x" && BigInt(is721) === 1n
      if (!isNft && (decimals === null || decimals === "0x")) return { kind: "other" }
      const [name, symbol, other] = await Promise.all([
        call(address, SELECTOR.name),
        call(address, SELECTOR.symbol),
        call(address, isNft ? SELECTOR.baseERC20 : SELECTOR.mirrorERC721),
      ])
      const base = {
        name: name ? decodeString(name) : "",
        symbol: symbol ? decodeString(symbol) : "",
      }
      return isNft
        ? { kind: "nft", ...base, token: decodeAddress(other) }
        : { kind: "token", ...base, nft: decodeAddress(other) }
    },
  }
}
