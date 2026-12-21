import { lookup as dnsLookup } from "node:dns/promises"
import { isIP } from "node:net"
import { type Api, InputFile } from "grammy"
import type { InlineKeyboardMarkup } from "grammy/types"
import sharp from "sharp"
import type { Sql } from "../../db"
import type { Logger } from "../../log"
import { classify } from "./errors"

/** Telegram's caption limit, counted on the text without HTML tags; longer cards go as text. */
export const CAPTION_MAX = 1024
/** Characters outside tags. A `<` with no closing `>` counts as text. */
export const captionLength = (html: string): number => {
  let n = 0
  for (let i = 0; i < html.length; i++) {
    const end = html[i] === "<" ? html.indexOf(">", i) : -1
    if (end === -1) n++
    else i = end
  }
  return n
}
/** How long a fetch may run in the background. */
const FETCH_TIMEOUT_MS = 15_000
/** How long a send waits for a first fetch before it goes as text; the fetch goes on without it. */
const WAIT_MS = 8000
/** Images that arrived after their send gave up, kept for the next send. */
const READY_MAX = 100
const MAX_BYTES = 5 * 1024 * 1024
/** NFT art is often animated and over 5 MB (WIRED's WebPs reach 5.7 MB); only the first frame is decoded. */
const MAX_NFT_BYTES = 10 * 1024 * 1024
const MAX_REDIRECTS = 3
/** Decoding stops above this many pixels, so a tiny file can't expand into gigabytes. */
const MAX_PIXELS = 40_000_000
const SIZE = 640
const BACKGROUND = "#1a2236"
const FAILURE_MEMORY_MS = 60 * 60 * 1000

/** The file_id Telegram returned for each token's padded image. */
export type ImageCache = {
  get(token: string): Promise<string | null>
  put(token: string, fileId: string): Promise<void>
  forget(token: string): Promise<void>
}

// shortcut: bot.token_images.token now holds any image key (a token, or an NFT key from `imageKeyFor`); rename the
// column in a later migration if that confuses. NFT rows are never deleted and a URL that changes only in its
// query string uploads again: prune keys that no card has used for 90 days if the table grows.
export function sqlImageCache(sql: Sql): ImageCache {
  return {
    async get(token) {
      const [r] = await sql<{ file_id: string }[]>`
        select file_id from bot.token_images where token = ${token}`
      return r?.file_id ?? null
    },
    async put(token, fileId) {
      await sql`
        insert into bot.token_images (token, file_id) values (${token}, ${fileId})
        on conflict do nothing`
    },
    async forget(token) {
      await sql`delete from bot.token_images where token = ${token}`
    },
  }
}

export type CardMessage = {
  chat: number
  thread?: number
  /** The cache key of the image: the token for token cards, the key from `imageKeyFor` for NFT cards. */
  imageKey: string
  /** The creator-set image URL, or null when this card has no image. It is never fetched directly. */
  imageUrl: string | null
  html: string
  reply_markup: InlineKeyboardMarkup
}

/** The message a card went out as, and whether it carries a photo. */
export type Sent = { messageId?: number; photo: boolean }

export type Images = {
  /** Sends the card as a padded photo with the HTML as caption, or as text when there is no usable image. */
  send(api: Pick<Api, "sendMessage" | "sendPhoto">, m: CardMessage): Promise<Sent>
  /**
   * Edits a sent card to `m`. A photo message gets a new caption; a text message gets the photo when there is one
   * to add. `later`: the image is still being fetched, so nothing was edited.
   */
  edit(
    api: Pick<Api, "editMessageText" | "editMessageCaption" | "editMessageMedia">,
    m: CardMessage & { messageId: number; photo: boolean },
  ): Promise<{ photo: boolean; later?: true }>
}

/** What a photo call answers with. An edit can answer `true` instead of the message. */
type PhotoMessage =
  | { message_id?: number; photo?: { file_id: string; width?: number; height?: number }[] }
  | true
/** Sends or edits a message with this photo. */
type Post = (photo: string | InputFile) => Promise<PhotoMessage>
/** The posted photo message; null for text instead; "late" when the image is not fetched yet. */
type Posted = { message: PhotoMessage } | null | "late"

/** A host's IP addresses. */
export type Lookup = (host: string) => Promise<string[]>
const systemLookup: Lookup = async (host) =>
  (await dnsLookup(host, { all: true })).map((a) => a.address)

/** Loopback, private, link-local, unique-local, shared, multicast and unspecified addresses. */
export function isInternal(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split(".").map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    )
  }
  const v = ip.toLowerCase()
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(v)
  if (mapped) {
    if (mapped[1]) return isInternal(mapped[1])
    const hi = Number.parseInt(mapped[2]!, 16)
    const lo = Number.parseInt(mapped[3]!, 16)
    return isInternal(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
  }
  return v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith("ff")
}

export type ImagesDeps = {
  fetch: typeof fetch
  /** DNS for the image hosts; tests pass a stand-in. */
  lookup?: Lookup
  cache: ImageCache
  log: Logger
  /** Milliseconds clock; tests move it. */
  now?: () => number
  /** How long a send waits for a first fetch (tests shorten it). */
  waitMs?: number
}

/** Square JPEG on the brand background, so every card has the same width whatever the creator uploaded. */
const pad = (bytes: Uint8Array): Promise<Buffer> =>
  sharp(bytes, { limitInputPixels: MAX_PIXELS, animated: false })
    .rotate()
    .resize(SIZE, SIZE, { fit: "contain", background: BACKGROUND })
    .flatten({ background: BACKGROUND })
    .jpeg({ quality: 85 })
    .toBuffer()

export function createImages(deps: ImagesDeps): Images {
  const now = deps.now ?? Date.now
  const lookup = deps.lookup ?? systemLookup

  /**
   * Creator URLs are attacker-controlled, so only https URLs whose host has no internal address are fetched.
   * shortcut: the host is resolved here and again when fetch connects, so a host that changes its answer in
   * between (DNS rebinding) could resolve to an internal address this check did not see; pin the
   * checked address in a custom dispatcher to close that.
   */
  async function allowed(raw: string): Promise<boolean> {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return false
    }
    if (url.protocol !== "https:") return false
    const host = url.hostname.replace(/^\[|\]$/g, "")
    if (isIP(host)) return !isInternal(host)
    const addresses = await lookup(host).catch(() => [])
    return addresses.length > 0 && !addresses.some(isInternal)
  }
  const waitMs = deps.waitMs ?? WAIT_MS
  // shortcut: in memory, at most READY_MAX images (oldest dropped); a restart loses them and the next
  // send fetches again.
  const ready = new Map<string, Uint8Array>()
  const keep = (key: string, bytes: Uint8Array) => {
    ready.set(key, bytes)
    if (ready.size > READY_MAX) ready.delete(ready.keys().next().value!)
  }
  const TOO_SLOW = Symbol("too slow")
  /** The promise's value, or TOO_SLOW once `ms` has passed. */
  const within = <T>(p: Promise<T>, ms: number): Promise<T | typeof TOO_SLOW> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<typeof TOO_SLOW>((r) => {
      timer = setTimeout(() => r(TOO_SLOW), ms)
    })
    return Promise.race([p, late]).finally(() => clearTimeout(timer))
  }
  // shortcut: failed tokens are remembered in this process for 1 hour; a restart forgets them and the
  // map grows by one entry per failing token. Upgrade path: a table with an expiry column.
  const failedUntil = new Map<string, number>()

  const recentlyFailed = (token: string): boolean => {
    const until = failedUntil.get(token)
    if (until === undefined) return false
    if (until > now()) return true
    failedUntil.delete(token)
    return false
  }

  const warnFailed = (token: string, reason: string) =>
    deps.log("warn", "image fetch failed", { token, reason })

  /**
   * Fetches the creator's image (following at most 3 https redirects, each checked like the first URL) and
   * pads it. Null on any failure, logged without the URL.
   */
  async function fetchPadded(token: string, imageUrl: string): Promise<Uint8Array | null> {
    const fail = (reason: string) => {
      warnFailed(token, reason)
      return null
    }
    try {
      const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
      let url = imageUrl
      let res: Response
      for (let hop = 0; ; hop++) {
        if (!(await allowed(url))) return fail("blocked address")
        res = await deps.fetch(url, { signal, redirect: "manual" })
        if (res.status < 300 || res.status >= 400) break
        void res.body?.cancel().catch(() => {})
        const location = res.headers.get("location")
        if (!location) return fail(`status ${res.status}`)
        if (hop >= MAX_REDIRECTS) return fail("too many redirects")
        url = new URL(location, url).toString()
      }
      const maxBytes = token.startsWith("nft:") ? MAX_NFT_BYTES : MAX_BYTES
      const type = res.headers.get("content-type")
      const reject = (reason: string) => {
        void res.body?.cancel().catch(() => {})
        return fail(reason)
      }
      if (res.status !== 200) return reject(`status ${res.status}`)
      // Some image hosts (IPFS gateways) send octet-stream; decoding decides whether it is an image.
      if (type && !type.startsWith("image/") && !type.startsWith("application/octet-stream"))
        return reject(`content-type ${type.slice(0, 40)}`)
      if (Number(res.headers.get("content-length")) > maxBytes) return reject("too large")
      const reader = res.body?.getReader()
      if (!reader) return fail("no body")
      const chunks: Uint8Array[] = []
      let size = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.length
        if (size > maxBytes) {
          await reader.cancel()
          return fail("too large")
        }
        chunks.push(value)
      }
      if (size === 0) return fail("empty body")
      return await pad(Buffer.concat(chunks)).catch(() => fail("decode"))
    } catch (err) {
      return fail(err instanceof Error ? err.name : "error")
    }
  }

  async function remember(
    token: string,
    photo: { file_id: string; width?: number; height?: number }[] | undefined,
  ) {
    if (!photo?.length) return
    const area = (p: { width?: number; height?: number }) => (p.width ?? 0) * (p.height ?? 0)
    const best = photo.reduce((a, b) => (area(b) >= area(a) ? b : a))
    // The alert is already sent; a failed cache write only costs one more upload.
    await deps.cache
      .put(token, best.file_id)
      .catch((err) => deps.log("warn", "image cache write failed", { error: String(err) }))
  }

  const photoOpts = (m: CardMessage) => ({
    parse_mode: "HTML" as const,
    message_thread_id: m.thread,
    caption: m.html,
    reply_markup: m.reply_markup,
  })

  /** Posts a stored file_id. A stale id is forgotten; media and rights failures return null (text). */
  async function sendCached(post: Post, m: CardMessage, fileId: string): Promise<Posted> {
    try {
      return { message: await post(fileId) }
    } catch (err) {
      const kind = classify(err).kind
      if (kind === "media") {
        // The stored id no longer works; the next alert uploads a fresh one.
        await deps.cache
          .forget(m.imageKey)
          .catch((e) => deps.log("warn", "image cache delete failed", { error: String(e) }))
      } else if (kind !== "rights") throw err
      return null
    }
  }

  /** Uploads fetched bytes and stores the file_id. A media rejection is remembered like a failed fetch. */
  async function upload(post: Post, m: CardMessage, bytes: Uint8Array): Promise<Posted> {
    try {
      const message = await post(new InputFile(bytes, "image.jpg"))
      if (message !== true) await remember(m.imageKey, message.photo)
      return { message }
    } catch (err) {
      // A chat may allow text but not media, so rights falls back too; the text send decides.
      const kind = classify(err).kind
      if (kind === "media") failedUntil.set(m.imageKey, now() + FAILURE_MEMORY_MS)
      else if (kind !== "rights") throw err
      return null
    }
  }

  async function cachedId(token: string): Promise<string | null> {
    // A cache that cannot be read is a miss: the alert still goes out.
    return deps.cache.get(token).catch((err) => {
      deps.log("warn", "image cache read failed", { error: String(err) })
      return null
    })
  }

  // The sender delivers to several chats at once, so one alert can request the same token image
  // several times at once. One fetch+upload per token is in flight; the other sends wait for it, then use the stored file_id (or the bytes).
  const inFlight = new Map<string, Promise<Uint8Array | null>>()

  /**
   * Posts the card's photo. A media or rights failure returns null so the caller uses text, and an image not
   * fetched within `wait` ms returns "late". A slow fetch goes on, and its image waits for the next send.
   */
  async function sendPhoto(post: Post, m: CardMessage, wait = waitMs): Promise<Posted> {
    const cached = await cachedId(m.imageKey)
    if (cached) return sendCached(post, m, cached)
    const early = ready.get(m.imageKey)
    if (early) {
      // Kept until one upload is stored or rejected, so the other chats don't fetch it again.
      const posted = await upload(post, m, early)
      if (posted || recentlyFailed(m.imageKey)) ready.delete(m.imageKey)
      return posted
    }
    const pending = inFlight.get(m.imageKey)
    if (pending) {
      const bytes = await within(pending, wait)
      if (bytes === TOO_SLOW) return "late"
      const stored = await cachedId(m.imageKey)
      if (stored) return sendCached(post, m, stored)
      if (!bytes || recentlyFailed(m.imageKey)) return null
      return upload(post, m, bytes)
    }
    if (recentlyFailed(m.imageKey)) return null
    let settle!: (b: Uint8Array | null) => void
    inFlight.set(
      m.imageKey,
      new Promise((r) => {
        settle = r
      }),
    )
    const done = (bytes: Uint8Array | null) => {
      if (!bytes) failedUntil.set(m.imageKey, now() + FAILURE_MEMORY_MS)
      inFlight.delete(m.imageKey)
      settle(bytes)
    }
    const fetching = fetchPadded(m.imageKey, m.imageUrl!)
    const bytes = await within(fetching, wait)
    if (bytes === TOO_SLOW) {
      deps.log("info", "image wait ran out", { token: m.imageKey })
      void fetching.then((late) => {
        if (late) keep(m.imageKey, late)
        done(late)
      })
      return "late"
    }
    try {
      return bytes ? await upload(post, m, bytes) : null
    } finally {
      done(bytes)
    }
  }

  /** Whether the card has an image that a caption can go with. */
  const wantsPhoto = (m: CardMessage) =>
    !!m.imageUrl?.startsWith("https://") && captionLength(m.html) <= CAPTION_MAX

  return {
    async send(api, m) {
      if (wantsPhoto(m)) {
        const posted = await sendPhoto((photo) => api.sendPhoto(m.chat, photo, photoOpts(m)), m)
        if (posted && posted !== "late")
          return {
            messageId: posted.message === true ? undefined : posted.message.message_id,
            photo: true,
          }
      }
      const message = await api.sendMessage(m.chat, m.html, {
        parse_mode: "HTML",
        message_thread_id: m.thread,
        reply_markup: m.reply_markup,
        link_preview_options: { is_disabled: true },
      })
      return { messageId: message?.message_id, photo: false }
    },

    async edit(api, m) {
      const opts = { parse_mode: "HTML" as const, reply_markup: m.reply_markup }
      if (m.photo) {
        await api.editMessageCaption(m.chat, m.messageId, { ...opts, caption: m.html })
        return { photo: true }
      }
      if (wantsPhoto(m)) {
        const posted = await sendPhoto(
          (media) =>
            api.editMessageMedia(
              m.chat,
              m.messageId,
              { type: "photo", media, caption: m.html, parse_mode: "HTML" },
              { reply_markup: m.reply_markup },
            ),
          m,
          // An edit never waits for a fetch: the sender would hold new alerts in every chat until it ends.
          0,
        )
        if (posted === "late") return { photo: false, later: true }
        if (posted) return { photo: true }
      }
      await api.editMessageText(m.chat, m.messageId, m.html, {
        ...opts,
        link_preview_options: { is_disabled: true },
      })
      return { photo: false }
    },
  }
}
