import { describe, expect, it } from "vitest"
import type { Card } from "../src/cards/card"
import {
  alertKeyboard,
  renderCard,
  renderNewTokens,
  toKeyboard,
} from "../src/platforms/telegram/render"

const CA = "0x3c19e7a4b2d0f8c61e95a3b7d4c2e0f19a8b9ab0"
const card: Card = {
  alert: "bonding",
  title: "BONDING 80%",
  ticker: "GOBLO",
  name: "Goblo",
  launchpad: "InkyPump",
  launchpadKey: "inkypump",
  rows: [
    ["curve", "■■■■■■■■□□ 80%"],
    ["mcap", "$212K"],
    ["volume", "$88.0K (1h)"],
    ["trades", "142 buys | 31 sells (1h)"],
    ["age", "2h 14m"],
    ["dev", "3 buys | 0 sells"],
  ],
  links: [],
  token: CA,
  imageUrl: "https://storage.inkypump.com/storage/v1/object/public/images/x.jpg",
}
const ctx = { linksBase: "https://go.makobot.xyz", botUsername: "makoinkbot" }

describe("renderCard", () => {
  it("matches the alert format: bold alert name, plain ticker, one code per line, padded labels, CA only", () => {
    expect(renderCard(card)).toBe(
      [
        "<b>BONDING 80%</b>",
        "$GOBLO",
        "Goblo · InkyPump",
        "",
        "<code>curve    ■■■■■■■■□□ 80%</code>",
        "<code>mcap     $212K</code>",
        "<code>volume   $88.0K (1h)</code>",
        "<code>trades   142 buys | 31 sells (1h)</code>",
        "<code>age      2h 14m</code>",
        "<code>dev      3 buys | 0 sells</code>",
        "",
        `CA   <code>${CA}</code>`,
      ].join("\n"),
    )
  })

  it.each([
    ["new", "NEW TOKEN"],
    ["bonding", "BONDING 90%"],
    ["pumping", "PUMPING"],
    ["bonded", "BONDED"],
    ["devsell", "DEV SELL"],
    ["big", "BIG BUY"],
    ["big", "BIG SELL"],
  ] as const)("leads the %s alert %s with its bold name, then the plain ticker", (alert, title) => {
    const [type, ticker, name] = renderCard({ ...card, alert, title }).split("\n")
    expect(type).toBe(`<b>${title}</b>`)
    expect(ticker).toBe("$GOBLO")
    expect(name).toBe("Goblo · InkyPump")
    expect(type).not.toContain("·")
  })

  it("widens the label column to fit `dev holds`", () => {
    const html = renderCard({
      ...card,
      rows: [
        ["sold", "12.4M (1.2%)"],
        ["dev holds", "6.8%"],
      ],
    })
    expect(html).toContain("<code>sold      12.4M (1.2%)</code>")
    expect(html).toContain("<code>dev holds 6.8%</code>")
  })

  it("escapes markup in name and ticker and keeps a quote-breakout URL inside one escaped link", () => {
    const html = renderCard({
      ...card,
      name: `<a href="https://evil">x</a> & co`,
      ticker: "<b>P</b>",
      links: [{ label: "X", url: `https://x.com/a"onmouseover="1` }],
    })
    expect(html).toContain("&lt;a href=&quot;https://evil&quot;&gt;x&lt;/a&gt; &amp; co · InkyPump")
    expect(html.split("\n")[1]).toBe("$&lt;b&gt;P&lt;/b&gt;")
    expect(html).toContain(`<a href="https://x.com/a&quot;onmouseover=&quot;1">X</a>`)
    expect(html.match(/<a /g)).toHaveLength(1)
  })

  it("escapes markup in row values and drops javascript:, data: and malformed links", () => {
    const html = renderCard({
      ...card,
      rows: [["mcap", "<i>$1</i> & more"]],
      links: [
        { label: "X", url: "javascript:alert(1)" },
        { label: "Telegram", url: "  JavaScript:alert(1)" },
        { label: "Website", url: "data:text/html,<script>1</script>" },
        { label: "Website", url: "not a url" },
        { label: "Website", url: "https://g.io/" },
      ],
    })
    expect(html).toContain("<code>mcap     &lt;i&gt;$1&lt;/i&gt; &amp; more</code>")
    expect(html).not.toMatch(/javascript:/i)
    expect(html).not.toContain("data:")
    expect(html).not.toContain("not a url")
    expect(html.match(/<a /g)).toHaveLength(1)
    expect(html.endsWith(`<a href="https://g.io/">Website</a>`)).toBe(true)
  })

  it("omits the links line when every link is unsafe", () => {
    const html = renderCard({ ...card, links: [{ label: "X", url: "javascript:alert(1)" }] })
    expect(html.endsWith(`CA   <code>${CA}</code>`)).toBe(true)
  })

  it("adds the links line after CA", () => {
    const html = renderCard({
      ...card,
      links: [
        { label: "X", url: "https://x.com/g" },
        { label: "Website", url: "https://g.io/" },
      ],
    })
    expect(
      html.endsWith(
        `<code>${CA}</code>\n<a href="https://x.com/g">X</a> · <a href="https://g.io/">Website</a>`,
      ),
    ).toBe(true)
  })
})

describe("alertKeyboard", () => {
  it("gives groups and channels Trade (redirect) and Watch (deep link)", () => {
    expect(alertKeyboard(card, { ...ctx, chatType: "supergroup", deliveryId: "d-1" })).toEqual({
      inline_keyboard: [
        [
          { text: "Trade", url: `https://go.makobot.xyz/t/${CA}?d=d-1` },
          { text: "Watch", url: `https://t.me/makoinkbot?start=w_${CA}` },
        ],
      ],
    })
  })

  it("gives DMs Trade, Watch and Mute callbacks", () => {
    expect(
      alertKeyboard(card, { ...ctx, chatType: "private", deliveryId: "d-2" }).inline_keyboard[0],
    ).toEqual([
      { text: "Trade", url: `https://go.makobot.xyz/t/${CA}?d=d-2` },
      { text: "Watch", callback_data: `w:${CA}` },
      { text: "Mute", callback_data: `m:${CA}` },
    ])
  })
})

describe("toKeyboard", () => {
  it("maps url buttons to links and the rest to callbacks", () => {
    expect(
      toKeyboard([[{ text: "A", url: "https://a.io" }, { text: "B", data: "b:1" }, { text: "C" }]]),
    ).toEqual({
      inline_keyboard: [
        [
          { text: "A", url: "https://a.io" },
          { text: "B", callback_data: "b:1" },
          { text: "C", callback_data: "noop" },
        ],
      ],
    })
  })
})

const entry = (i: number, name = `Token ${i}`) => ({
  token: `0x${String(i).padStart(40, "0")}`,
  name,
  ticker: `T${i}`,
})

describe("renderNewTokens", () => {
  it("lists up to 10 newest first, each line one t_ link, then the rest as a count", () => {
    const html = renderNewTokens(
      {
        type: "newtokens",
        launchpad: "InkyPump",
        entries: Array.from({ length: 15 }, (_, i) => entry(i + 1)),
      },
      "makoinkbot",
    )
    const lines = html.split("\n")
    expect(lines.slice(0, 3)).toEqual(["<b>NEW TOKENS</b>", "InkyPump", ""])
    expect(lines[3]).toBe(
      `<a href="https://t.me/makoinkbot?start=t_${entry(15).token}">Token 15 · $T15</a>`,
    )
    expect(lines).toHaveLength(3 + 10 + 1)
    expect(lines.at(-2)).toContain("Token 6 · $T6")
    expect(lines.at(-1)).toBe("and 5 more tokens")
  })

  it("says 1 more token in the singular and nothing when all fit", () => {
    const eleven = Array.from({ length: 11 }, (_, i) => entry(i + 1))
    const one = renderNewTokens({ type: "newtokens", launchpad: "InkyPump", entries: eleven }, "b")
    expect(one.split("\n").at(-1)).toBe("and 1 more token")
    const three = renderNewTokens(
      { type: "newtokens", launchpad: "InkyPump", entries: eleven.slice(0, 3) },
      "b",
    )
    expect(three).not.toContain("more token")
  })

  it("escapes names and tickers", () => {
    const html = renderNewTokens(
      {
        type: "newtokens",
        launchpad: "InkyPump",
        entries: [{ token: entry(1).token, name: "<b>x</b>", ticker: "A&B" }],
      },
      "b",
    )
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt; · $A&amp;B</a>")
  })
})

describe("renderCard trade links", () => {
  const trader = `0x${"ab".repeat(20)}`
  const txHash = `0x${"cd".repeat(32)}`
  const big: Card = { ...card, alert: "big", title: "BIG BUY", rows: [["bought", "1.00 ETH"]] }
  const line = (c: Card) => renderCard(c).split("\n")[5]

  it("prints the buyer and transaction links under the rows", () => {
    const out = renderCard({ ...big, trade: { side: "buy", trader, txHash } }).split("\n")
    expect(out[4]).toBe("<code>bought   1.00 ETH</code>")
    expect(out[5]).toBe(
      `<a href="https://explorer.inkonchain.com/address/${trader}">Buyer 0xabab…abab</a> · <a href="https://explorer.inkonchain.com/tx/${txHash}">Txn</a>`,
    )
  })

  it("labels a sell's trader Seller", () => {
    expect(line({ ...big, trade: { side: "sell", trader, txHash } })).toContain(">Seller 0x")
  })

  it("leaves out a malformed trader or transaction hash, and the line when both are malformed", () => {
    const bad = "0xabc<script>"
    expect(line({ ...big, trade: { side: "buy", trader: bad, txHash } })).toBe(
      `<a href="https://explorer.inkonchain.com/tx/${txHash}">Txn</a>`,
    )
    expect(line({ ...big, trade: { side: "buy", trader, txHash: bad } })).toMatch(
      /^<a href=".*Buyer.*<\/a>$/,
    )
    expect(renderCard({ ...big, trade: { side: "buy", trader: bad, txHash: bad } })).not.toContain(
      "explorer",
    )
  })

  it("a card without trade details has no link line", () => {
    expect(renderCard(big)).not.toContain("explorer")
  })
})
