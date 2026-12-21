import { expect, it } from "vitest"
import { rpcChainReader } from "../src/chain"

const A = "0x00000000000000000000000000000000000000d1"
const B = "0x00000000000000000000000000000000000000d2"
const word = (hex: string) => hex.padStart(64, "0")
const str = (s: string) => {
  const b = Buffer.from(s).toString("hex")
  return `0x${word("20")}${word(s.length.toString(16))}${b.padEnd(64, "0")}`
}
const addrWord = (a: string) => `0x${word(a.slice(2))}`

/** A node that answers by selector: (synthetic) responses in the ABI's encoding. */
function node(o: { code: string; answers: Record<string, string | null> }) {
  return (async (_url: unknown, init: { body: string }) => {
    const { method, params } = JSON.parse(init.body)
    if (method === "eth_getCode") return Response.json({ result: o.code })
    const data: string = params[0].data
    const key = data.slice(0, 10)
    const r = o.answers[key]
    return Response.json(
      r === null || r === undefined ? { error: { message: "execution reverted" } } : { result: r },
    )
  }) as unknown as typeof fetch
}

it("an address with no code is none", async () => {
  const r = rpcChainReader("http://x", node({ code: "0x", answers: {} }))
  expect(await r.inspect(A)).toEqual({ kind: "none" })
})

it("a contract that is neither is other", async () => {
  const r = rpcChainReader("http://x", node({ code: "0x60", answers: {} }))
  expect(await r.inspect(A)).toEqual({ kind: "other" })
})

it("(synthetic) a DN404 token names its NFT, and the NFT names its token", async () => {
  const token = rpcChainReader(
    "http://x",
    node({
      code: "0x60",
      answers: {
        "0x313ce567": `0x${word("12")}`,
        "0x06fdde03": str("Example Token"),
        "0x95d89b41": str("EXW"),
        "0x4ef41efc": addrWord(B),
      },
    }),
  )
  expect(await token.inspect(A)).toEqual({
    kind: "token",
    name: "Example Token",
    symbol: "EXW",
    nft: B,
  })
  const nft = rpcChainReader(
    "http://x",
    node({
      code: "0x60",
      answers: {
        "0x01ffc9a7": `0x${word("1")}`,
        "0x06fdde03": str("Example Worlds"),
        "0x95d89b41": str("EXWN"),
        "0x97e5311c": addrWord(A),
      },
    }),
  )
  expect(await nft.inspect(B)).toEqual({
    kind: "nft",
    name: "Example Worlds",
    symbol: "EXWN",
    token: A,
  })
})

it("(synthetic) a token that answers supportsInterface with empty data is still a token", async () => {
  const r = rpcChainReader(
    "http://x",
    node({
      code: "0x60",
      answers: {
        "0x01ffc9a7": "0x",
        "0x313ce567": `0x${word("12")}`,
        "0x06fdde03": str("Wrapped Ether"),
      },
    }),
  )
  expect(await r.inspect(A)).toMatchObject({ kind: "token", name: "Wrapped Ether" })
})

it("a plain token has no NFT, and a failed code read throws", async () => {
  const plain = rpcChainReader(
    "http://x",
    node({
      code: "0x60",
      answers: {
        "0x313ce567": `0x${word("12")}`,
        "0x06fdde03": str("T"),
        "0x4ef41efc": `0x${word("0")}`,
      },
    }),
  )
  expect(await plain.inspect(A)).toMatchObject({ kind: "token", symbol: "", nft: null })
  const down = rpcChainReader(
    "http://x",
    (async () => new Response("", { status: 503 })) as typeof fetch,
  )
  await expect(down.inspect(A)).rejects.toThrow()
})
