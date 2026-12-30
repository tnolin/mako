import { afterAll, beforeEach, describe, expect, it } from "vitest"
import type { Sql } from "../src/db"
import { descriptionHtml, nameKey, parseUpcomingLine, slugOf } from "../src/upcoming"
import { resetDb, testDatabaseUrl } from "./helpers/db"
import { OPERATOR, upcomingBot } from "./helpers/upcoming"

let sql: Sql
let h: Awaited<ReturnType<typeof upcomingBot>>["h"]
const X = "https://x.com/ExampleWorlds"
const rows = () => sql`select * from bot.upcoming order by slug`
const sent = () => h.calls.filter((c) => c.method === "sendMessage")

beforeEach(async () => {
  await sql?.end()
  sql = await resetDb(testDatabaseUrl())
  h = (await upcomingBot(sql)).h
})
afterAll(() => sql.end())

describe("names and slugs", () => {
  it("slugs are lowercase letters and digits joined by _", () => {
    expect(slugOf("Example Worlds")).toBe("example_worlds")
    expect(slugOf("  Ex--ample!! Worlds 2 ")).toBe("ex_ample_worlds_2")
    expect(slugOf("a".repeat(60))).toHaveLength(40)
    expect(slugOf("a".repeat(39) + " b")).toBe("a".repeat(39))
    expect(slugOf("!!!")).toBe("")
  })
  it("names are compared without case, spaces and punctuation", () => {
    expect(nameKey("Example-Worlds")).toBe(nameKey("example worlds"))
  })
  it("a name ends at the first link, and links must be https on the right hosts", () => {
    expect(parseUpcomingLine(`Example Worlds ${X} https://example.org`)).toEqual({
      name: "Example Worlds",
      x: X,
      website: "https://example.org/",
    })
    for (const bad of [
      "Example Worlds",
      `Example Worlds http://x.com/a`,
      `Example Worlds https://twitter.com/a`,
      `Example Worlds https://x.com.evil.test/a`,
      `Example Worlds ${X} http://example.org`,
      `Example Worlds ${X} https://a.test https://b.test`,
      `${X}`,
      `T ${X}`.replace("T", "t"),
      `!!! ${X}`,
    ])
      expect(typeof parseUpcomingLine(bad), bad).toBe("string")
  })
  it("the description keeps bold, escapes the rest and stops at 300 characters", () => {
    const text = "/upcoming N x\nA <b>bold</b> & more"
    const at = text.indexOf("\n") + 1
    expect(descriptionHtml(text, [{ type: "bold", offset: at + 5, length: 4 }], at)).toEqual({
      html: "A &lt;b&gt;<b>bold</b>&lt;/b&gt; &amp; more",
    })
    const t2 = "x\nA bold one"
    expect(descriptionHtml(t2, [{ type: "bold", offset: 4, length: 4 }], 2)).toEqual({
      html: "A <b>bold</b> one",
    })
    expect(descriptionHtml("x\n  \n", [], 2)).toEqual({ html: null })
    expect(typeof descriptionHtml(`x\n${"a".repeat(301)}`, [], 2)).toBe("string")
    expect(descriptionHtml(`x\n${"a".repeat(300)}`, [], 2)).toMatchObject({ html: "a".repeat(300) })
  })
})

describe("/upcoming", () => {
  it("adds a launch and replies with both links", async () => {
    await h.text(`/upcoming Example Worlds ${X} https://example.org\nA world <3\nof things`, {
      from: OPERATOR,
    })
    const [r] = await rows()
    expect(r).toMatchObject({
      slug: "example_worlds",
      name: "Example Worlds",
      x_url: X,
      website: "https://example.org/",
      description: "A world &lt;3\nof things",
      image_file_id: null,
      token: null,
      nft: null,
      live_at: null,
    })
    expect(h.last("sendMessage")!.text).toBe(
      "Example Worlds added\nShare either link so people can watch it:\nhttps://go.makobot.xyz/example_worlds\nhttps://t.me/makoinkbot?start=u_example_worlds",
    )
  })

  it("a photo's caption makes the photo the image, and a repeat updates", async () => {
    await h.update({
      message: {
        message_id: 1,
        date: 0,
        chat: { id: OPERATOR, type: "private" },
        from: { id: OPERATOR, is_bot: false, first_name: "O" },
        photo: [
          { file_id: "SMALL", width: 90, height: 90 },
          { file_id: "BIG", width: 640, height: 640 },
        ],
        caption: `/upcoming Example Worlds ${X}\nFirst`,
        caption_entities: [{ type: "bot_command", offset: 0, length: 9 }],
      },
    })
    expect((await rows())[0]).toMatchObject({ image_file_id: "BIG", description: "First" })
    await h.text(`/upcoming example worlds ${X} https://example.org`, { from: OPERATOR })
    const [r] = await rows()
    expect(r).toMatchObject({ name: "example worlds", image_file_id: "BIG", description: null })
    expect(r!.website).toBe("https://example.org/")
    expect(h.last("sendMessage")!.text).toMatch(/^example worlds updated/)
    expect(await rows()).toHaveLength(1)
  })

  it("names and links are escaped in the reply", async () => {
    await h.text(`/upcoming <b>Ex & Co ${X}`, { from: OPERATOR })
    expect(h.last("sendMessage")!.text).toMatch(/^&lt;b&gt;Ex &amp; Co added/)
  })

  it("refuses bad input and names the first part of an existing path", async () => {
    for (const t of [
      "/upcoming",
      "/upcoming Example Worlds",
      "/upcoming Example Worlds http://x.com/a",
      "/upcoming T https://x.com/a",
      "/upcoming Inkypump https://x.com/a",
      `/upcoming Example Worlds ${X}\n${"a".repeat(301)}`,
    ]) {
      h.clear()
      await h.text(t, { from: OPERATOR })
      expect(sent(), t).toHaveLength(1)
    }
    expect(await rows()).toHaveLength(0)
  })

  it("answers nobody else, in a group, or with the setting empty", async () => {
    await h.text(`/upcoming Example Worlds ${X}`, { from: 5 })
    await h.text(`/upcoming Example Worlds ${X}`, {
      from: OPERATOR,
      chat: { id: -1001, type: "supergroup", title: "G" },
    })
    const off = (await upcomingBot(sql, { operatorId: undefined })).h
    await off.text(`/upcoming Example Worlds ${X}`, { from: OPERATOR })
    expect(await rows()).toHaveLength(0)
    expect(sent()).toHaveLength(0)
    expect(off.calls.filter((c) => c.method === "sendMessage")).toHaveLength(0)
  })
})
