import { type AddressInfo, connect } from "node:net"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { Sql } from "../src/db"
import { LAUNCHPADS, type Launchpad, TokenLaunchpads, tradeTarget } from "../src/launchpads"
import { createLinkServer, logNftClick, logTradeClick, MAX_CLICK_WRITES } from "../src/links"
import { resetDb, testDatabaseUrl } from "./helpers/db"

const CA = "0x5ab27c4e9d1f03b8a6e2c5d7f940b1a8c3d6e3c8"
const D = "3f2b8a2e-1c4d-4e5f-8a9b-0c1d2e3f4a5b"

describe("redirect by launchpad", () => {
  const OTHER = "0x1111111111111111111111111111111111111111"
  const two: Record<string, Launchpad> = {
    ...LAUNCHPADS,
    otherpad: {
      tradesOnLaunchpad: true,
      name: "Otherpad",
      tradeUrl: (ca) => `https://otherpad.example/${ca}`,
      refParam: "r",
      refEnv: "OTHERPAD_REF_CODE",
      referralUrl: () => "https://otherpad.example",
    },
  }
  /** Serves one Trade redirect and returns its Location. The click log never resolves. */
  async function redirect(target: (ca: string) => string, ca: string): Promise<string | null> {
    const server = createLinkServer({
      target,
      join: () => "https://inkypump.com/ink",
      onClick: () => new Promise(() => {}),
      log: () => {},
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    try {
      const port = (server.address() as AddressInfo).port
      const res = await fetch(`http://127.0.0.1:${port}/t/${ca}`, { redirect: "manual" })
      expect(res.status).toBe(302)
      return res.headers.get("location")
    } finally {
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    }
  }

  it("the redirect never waits on the click log", async () => {
    const target = tradeTarget(new TokenLaunchpads([[CA, "inkypump"]]), { INKYPUMP_REF_CODE: "M" })
    expect(await redirect(target, CA)).toBe(`https://inkypump.com/ink/trade/${CA}?ref=M`)
  })

  it("sends each token to its own launchpad, and an unknown token to HyperBloom", async () => {
    const target = tradeTarget(
      new TokenLaunchpads([[CA, "otherpad"]]),
      { INKYPUMP_REF_CODE: "M", OTHERPAD_REF_CODE: "T" },
      two,
    )
    expect(await redirect(target, CA)).toBe(`https://otherpad.example/${CA}?r=T`)
    expect(await redirect(target, OTHER)).toBe(`https://www.hyb.ag/token/${OTHER}`)
  })
})

describe("redirect server", () => {
  const clicks: [string | null, string | null][] = []
  const nftClicks: [string, string | null][] = []
  let base = ""
  const server = createLinkServer({
    target: (ca) => `https://inkypump.com/ink/trade/${ca}?ref=MAKO`,
    join: () => "https://inkypump.com/ink/join/MAKO",
    onClick: async (ca, d) => {
      clicks.push([ca, d])
      throw new Error("db stub: the request path must not depend on this")
    },
    onNftClick: async (target, d) => {
      nftClicks.push([target, d])
    },
    log: () => {},
  })
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  )
  const get = (path: string, ua = "Mozilla/5.0") =>
    fetch(`${base}${path}`, { redirect: "manual", headers: { "user-agent": ua } })

  it("302s to the launchpad with the referral code, lowercasing the address", async () => {
    const res = await get(`/t/${CA.toUpperCase().replace("0X", "0x")}?d=${D}`)
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toBe(`https://inkypump.com/ink/trade/${CA}?ref=MAKO`)
    expect(res.headers.get("cache-control")).toBe("no-store")
    await vi.waitFor(() => expect(clicks).toContainEqual([CA, D]))
  })

  it("resolves a checksummed (mixed-case) address to the lowercase token", async () => {
    clicks.length = 0
    const mixed = `0x${[...CA.slice(2)].map((c, i) => (i % 2 ? c.toUpperCase() : c)).join("")}`
    expect(mixed).not.toBe(CA)
    const res = await get(`/t/${mixed}`)
    expect(res.headers.get("location")).toBe(`https://inkypump.com/ink/trade/${CA}?ref=MAKO`)
    await vi.waitFor(() => expect(clicks).toEqual([[CA, null]]))
  })

  it("302s /inkypump to the referral join link and logs it as a click with no token", async () => {
    clicks.length = 0
    const res = await get("/inkypump")
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toBe("https://inkypump.com/ink/join/MAKO")
    await vi.waitFor(() => expect(clicks).toEqual([[null, null]]))
  })

  it.each(["/inkypump/x", "/t/0x123", "/t/javascript:alert(1)", "/", "/t/", `/x/${CA}`])(
    "404s %s",
    async (path) => {
      expect((await get(path)).status).toBe(404)
    },
  )

  it("redirects but does not log bot user agents", async () => {
    clicks.length = 0
    const res = await get(`/t/${CA}`, "TelegramBot (like TwitterBot)")
    expect(res.status).toBe(302)
    await new Promise((r) => setTimeout(r, 20))
    expect(clicks).toEqual([])
  })

  it("answers 404 to a request target that is not a valid URL and keeps serving", async () => {
    const { port } = server.address() as AddressInfo
    const raw = await new Promise<string>((resolve, reject) => {
      const sock = connect(port, "127.0.0.1", () =>
        sock.write("GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"),
      )
      let out = ""
      sock.on("data", (b) => {
        out += b
      })
      sock.on("close", () => resolve(out))
      sock.on("error", reject)
    })
    expect(raw.startsWith("HTTP/1.1 404")).toBe(true)
    expect((await get(`/t/${CA}`)).status).toBe(302)
  })

  it("302s /n/c/<slug> to the OpenSea collection page and logs the click", async () => {
    nftClicks.length = 0
    const res = await get(`/n/c/ink-hornet?d=${D}`)
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toBe("https://opensea.io/collection/ink-hornet")
    expect(res.headers.get("cache-control")).toBe("no-store")
    await vi.waitFor(() => expect(nftClicks).toEqual([["ink-hornet", D]]))
  })

  it("302s /n/i/<ca>/<id> to the OpenSea item page, lowercasing the contract", async () => {
    nftClicks.length = 0
    const res = await get(`/n/i/${CA.toUpperCase().replace("0X", "0x")}/1485`)
    expect(res.headers.get("location")).toBe(`https://opensea.io/item/ink/${CA}/1485`)
    await vi.waitFor(() => expect(nftClicks).toEqual([[CA, null]]))
  })

  it("302s /n/s/<slug> to the collection's sales activity", async () => {
    const res = await get("/n/s/ink-hornet")
    expect(res.headers.get("location")).toBe(
      "https://opensea.io/collection/ink-hornet/activity?activityTypes=sale",
    )
  })

  it("302s /n/a/<ca> to the collection by contract", async () => {
    const res = await get(`/n/a/${CA}`)
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toBe(`https://explorer.inkonchain.com/token/${CA}`)
  })

  it("302s /n/x/lil-dudes to https://nftx.io/ink/collections/lil-dudes and logs nftx:lil-dudes", async () => {
    nftClicks.length = 0
    const res = await get(`/n/x/lil-dudes?d=${D}`)
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toBe("https://nftx.io/ink/collections/lil-dudes")
    expect(res.headers.get("cache-control")).toBe("no-store")
    await vi.waitFor(() => expect(nftClicks).toEqual([["nftx:lil-dudes", D]]))
  })

  it("302s /n/xi/lil-dudes/195 to the item page", async () => {
    nftClicks.length = 0
    const res = await get("/n/xi/lil-dudes/195")
    expect(res.headers.get("location")).toBe("https://nftx.io/ink/collections/lil-dudes/195")
    await vi.waitFor(() => expect(nftClicks).toEqual([["nftx:lil-dudes", null]]))
  })

  it("302s /p/nftx to https://nftx.io/ without logging", async () => {
    nftClicks.length = 0
    expect((await get("/p/nftx")).headers.get("location")).toBe("https://nftx.io/")
    await new Promise((r) => setTimeout(r, 20))
    expect(nftClicks).toEqual([])
  })

  it("logs /p/nftx as an nft_click when a card's delivery opens it, but not the NFTs screen's link", async () => {
    nftClicks.length = 0
    const res = await get(`/p/nftx?d=${D}`)
    expect(res.headers.get("location")).toBe("https://nftx.io/")
    await vi.waitFor(() => expect(nftClicks).toEqual([["nftx:", D]]))
    nftClicks.length = 0
    await get("/p/nftx?d=not-a-delivery")
    await new Promise((r) => setTimeout(r, 20))
    expect(nftClicks).toEqual([])
  })

  it("302s the platform links without logging them", async () => {
    nftClicks.length = 0
    expect((await get("/p/opensea")).headers.get("location")).toBe("https://opensea.io")
    expect((await get("/p/chimera")).headers.get("location")).toBe("https://www.chimeras.ink/")
    await new Promise((r) => setTimeout(r, 20))
    expect(nftClicks).toEqual([])
  })

  it.each([
    "/n/c/",
    "/n/c/Bad_Slug",
    `/n/c/${"a".repeat(101)}`,
    "/n/c/ink-hornet/x",
    "/n/i/0x123/1",
    `/n/i/${CA}/abc`,
    `/n/i/${CA}/${"1".repeat(79)}`,
    `/n/i/${CA}`,
    "/n/a/0x123",
    "/n/x/",
    "/n/x/Lil-Dudes",
    "/n/x/lil%2F..%2Fx",
    "/n/x/lil-dudes/195",
    `/n/x/${"a".repeat(101)}`,
    "/n/xi/lil-dudes",
    "/n/xi/lil-dudes/0x1f",
    "/n/xi/lil-dudes/",
    `/n/xi/lil-dudes/${"1".repeat(79)}`,
    `/n/xi/${"a".repeat(101)}/1`,
    "/n/xi/Lil-Dudes/195",
    "/p/other",
  ])("404s %s", async (path) => {
    expect((await get(path)).status).toBe(404)
  })

  it("does not log NFT clicks from bot user agents", async () => {
    nftClicks.length = 0
    expect((await get("/n/c/ink-hornet", "TelegramBot (like TwitterBot)")).status).toBe(302)
    await new Promise((r) => setTimeout(r, 20))
    expect(nftClicks).toEqual([])
  })

  it("drops a d that is not a uuid", async () => {
    clicks.length = 0
    await get(`/t/${CA}?d=1%27%3Bdrop`)
    await vi.waitFor(() => expect(clicks).toEqual([[CA, null]]))
  })
})

describe("logTradeClick", () => {
  let sql: Sql
  beforeAll(async () => {
    sql = await resetDb(testDatabaseUrl())
  })
  afterAll(() => sql.end())

  it("records the alert kind and chat type, with a chat id only for groups and channels", async () => {
    const [g] = await sql<{ id: string }[]>`
      insert into bot.deliveries (chat_id, chat_type, alert, token, dedupe_key, priority, event_ts, card)
      values (-1001, 'supergroup', 'bonding', ${CA}, 'k1', 2, now(), '{}') returning id::text`
    const [p] = await sql<{ id: string }[]>`
      insert into bot.deliveries (chat_id, chat_type, alert, token, dedupe_key, priority, event_ts, card)
      values (777, 'private', 'new', ${CA}, 'k2', 5, now(), '{}') returning id::text`
    await logTradeClick(sql, CA, g!.id)
    await logTradeClick(sql, CA, p!.id)
    await logTradeClick(sql, CA, null)
    await logTradeClick(sql, null, null)
    const rows =
      await sql`select chat_type, chat_id::text, action, token, params from bot.user_actions order by id`
    expect(rows).toEqual([
      {
        chat_type: "supergroup",
        chat_id: "-1001",
        action: "trade_click",
        token: CA,
        params: { d: g!.id, kind: "bonding" },
      },
      {
        chat_type: "private",
        chat_id: null,
        action: "trade_click",
        token: CA,
        params: { d: null, kind: "new" },
      },
      {
        chat_type: "private",
        chat_id: null,
        action: "trade_click",
        token: CA,
        params: { d: null, kind: null },
      },
      {
        chat_type: "private",
        chat_id: null,
        action: "trade_click",
        token: null,
        params: { d: null, kind: "join" },
      },
    ])
  })
})

describe("logNftClick", () => {
  let sql: Sql
  beforeAll(async () => {
    sql = await resetDb(testDatabaseUrl())
  })
  afterAll(() => sql.end())

  it("records nft_click with the alert kind and chat type, and a chat id only for groups", async () => {
    const [g] = await sql<{ id: string }[]>`
      insert into bot.deliveries (chat_id, chat_type, alert, token, dedupe_key, priority, event_ts, card)
      values (-1001, 'supergroup', 'minted', ${CA}, 'k1', 3, now(), '{}') returning id::text`
    const [p] = await sql<{ id: string }[]>`
      insert into bot.deliveries (chat_id, chat_type, alert, token, dedupe_key, priority, event_ts, card)
      values (777, 'private', 'sale', ${CA}, 'k2', 5, now(), '{}') returning id::text`
    await logNftClick(sql, CA, g!.id)
    await logNftClick(sql, "ink-hornet", p!.id)
    await logNftClick(sql, CA, null)
    expect(
      await sql`select chat_type, chat_id::text, action, token, params from bot.user_actions order by id`,
    ).toEqual([
      {
        chat_type: "supergroup",
        chat_id: "-1001",
        action: "nft_click",
        token: CA,
        params: { d: g!.id, kind: "minted" },
      },
      {
        chat_type: "private",
        chat_id: null,
        action: "nft_click",
        token: "ink-hornet",
        params: { d: null, kind: "sale" },
      },
      {
        chat_type: "private",
        chat_id: null,
        action: "nft_click",
        token: CA,
        params: { d: null, kind: null },
      },
    ])
  })
})

describe("click write limit", () => {
  it("skips logging while too many writes are in flight, and resumes once they finish", async () => {
    const release: (() => void)[] = []
    let started = 0
    const server = createLinkServer({
      target: (ca) => `https://inkypump.com/ink/trade/${ca}`,
      join: () => "https://inkypump.com/ink/join/MAKO",
      onClick: () => {
        started++
        return new Promise<void>((r) => release.push(r))
      },
      log: () => {},
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const hit = async () => {
      const res = await fetch(`${base}/t/${CA}`, { redirect: "manual" })
      expect(res.status).toBe(302)
    }
    try {
      for (let i = 0; i < MAX_CLICK_WRITES + 10; i++) await hit()
      await vi.waitFor(() => expect(started).toBe(MAX_CLICK_WRITES))
      for (const r of release.splice(0)) r()
      await new Promise((r) => setTimeout(r, 20))
      await hit()
      await vi.waitFor(() => expect(started).toBe(MAX_CLICK_WRITES + 1))
    } finally {
      for (const r of release.splice(0)) r()
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})
