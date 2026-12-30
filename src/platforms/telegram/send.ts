import type { Api } from "grammy"
import type { Payload } from "../../cards/card"
import type { ChatType } from "../../delivery/recipients"
import type { Viewer } from "../../delivery/viewer"
import type { Handles } from "../../known-wallets"
import type { SameName, Subject, VerifiedKind } from "../../verified"
import { classify, type Failure, sendFirstPhoto } from "./errors"
import type { Images } from "./images"
import {
  alertKeyboard,
  nftAlertKeyboard,
  renderCard,
  renderNewTokens,
  renderNftAlert,
  toKeyboard,
} from "./render"

export type PendingRow = {
  id: string
  chat_id: string
  chat_type: ChatType
  thread_id: number | null
  alert: string
  token: string | null
  card: Payload
  attempts: number
  /** Set on a sent delivery whose card changed: the message to edit. */
  message_id?: string | null
  /** Whether that message carries a photo. */
  sent_photo?: boolean | null
}

export type SendResult =
  | { ok: true; messageId?: number | undefined; photo?: boolean }
  | ({ ok: false } & Failure)

/**
 * Sends one delivery, as a photo with the alert as caption or as plain text, or edits its message when the row has
 * one. Never throws.
 */
export function createSend(
  api: Pick<
    Api,
    "sendMessage" | "sendPhoto" | "editMessageText" | "editMessageCaption" | "editMessageMedia"
  > &
    Partial<Pick<Api, "pinChatMessage">>,
  opts: {
    linksBase: string
    botUsername: string
    images: Images
    /** DM alerts open with the buttons in the state the user already set. Absent: all inactive. */
    viewer?: Viewer
    /** Whether a group's or channel's Trade button opens the token's launchpad. Absent: none does. */
    opensLaunchpad?: (chatId: string) => Promise<boolean>
    /** Whether an alert's token or collection carries the verified badge. Absent: none does. */
    verified?: (kind: VerifiedKind, address: string) => Promise<boolean>
    /** The verified token or collection a card's subject copies. Absent: none is reported. */
    sameName?: (subject: Subject) => Promise<SameName | undefined>
    /** The X handles of the known wallets among these. Absent: cards show addresses only. */
    handles?: (addresses: string[]) => Promise<Handles>
  },
): (row: PendingRow) => Promise<SendResult> {
  return async (row) => {
    const chat = Number(row.chat_id)
    const thread = row.thread_id ?? undefined
    try {
      const p = row.card
      // An announcement keeps its message id, to delete it later, and is pinned in a group when asked to.
      const posted = async (
        announce: { pin: boolean } | undefined,
        message: { message_id: number },
      ): Promise<{ messageId?: number }> => {
        if (!announce) return {}
        if (announce.pin && (row.chat_type === "group" || row.chat_type === "supergroup"))
          await api
            .pinChatMessage?.(chat, message.message_id, { disable_notification: true })
            .catch(() => {})
        return { messageId: message.message_id }
      }
      if (p.type === "text") {
        const message = await api.sendMessage(chat, p.html, {
          parse_mode: "HTML",
          message_thread_id: thread,
          link_preview_options: { is_disabled: true },
          reply_markup: p.buttons ? toKeyboard(p.buttons) : undefined,
        })
        return { ok: true, ...(await posted(p.announce, message)) }
      }
      if (p.type === "photo") {
        const markup = p.buttons ? toKeyboard(p.buttons) : undefined
        // An image Telegram rejects must not cost the recipient the card: the next image, then plain text.
        let message = { message_id: 0 }
        const sent = await sendFirstPhoto(
          [p.image.fileId ?? p.image.url, p.fallback?.fileId ?? p.fallback?.url],
          async (image) =>
            (message = await api.sendPhoto(chat, image, {
              caption: p.html,
              parse_mode: "HTML",
              message_thread_id: thread,
              reply_markup: markup,
            })),
        )
        if (sent) return { ok: true, photo: true, ...(await posted(p.announce, message)) }
        message = await api.sendMessage(chat, p.html, {
          parse_mode: "HTML",
          message_thread_id: thread,
          link_preview_options: { is_disabled: true },
          reply_markup: markup,
        })
        return { ok: true, ...(await posted(p.announce, message)) }
      }
      // Looked up at send time, so /verify and /unverify apply to cards already queued. A failed lookup
      // sends the alert without the badge.
      const verified = async (kind: VerifiedKind, address: string) =>
        (await opts.verified?.(kind, address).catch(() => false)) ?? false
      const sameName = async (subject: Subject) =>
        await opts.sameName?.(subject).catch(() => undefined)
      if (p.type === "newtokens") {
        const badged = new Set<string>()
        await Promise.all(
          p.entries.map(async ({ token }) => {
            if (await verified("token", token)) badged.add(token.toLowerCase())
          }),
        )
        await api.sendMessage(chat, renderNewTokens(p, opts.botUsername, badged), {
          parse_mode: "HTML",
          message_thread_id: thread,
          link_preview_options: { is_disabled: true },
        })
        return { ok: true }
      }
      // Best effort: a failed lookup sends the alert with inactive buttons.
      const mine = row.chat_type === "private" && opts.viewer ? opts.viewer : null
      // Looked up at send time too, and a failed lookup sends the card with addresses only.
      const handles = async (addresses: string[]) =>
        addresses.length ? await opts.handles?.(addresses).catch(() => undefined) : undefined
      if (p.type === "nftalert") {
        const state = await mine?.nft(chat, p.card.contract).catch(() => undefined)
        await opts.images.send(api, {
          chat,
          thread,
          imageKey: p.card.imageKey,
          imageUrl: p.image ? p.card.imageUrl : null,
          html: renderNftAlert(
            p.card,
            await verified("nft", p.card.contract),
            await handles(Object.values(p.card.wallets ?? {})),
            await sameName({ address: p.card.contract, name: p.card.name }),
            opts.botUsername,
          ),
          reply_markup: nftAlertKeyboard(p.card, {
            linksBase: opts.linksBase,
            chatType: row.chat_type,
            deliveryId: row.id,
            ...(state ? { state } : {}),
          }),
        })
        return { ok: true }
      }
      const state = await mine?.token(chat, p.card.token).catch(() => undefined)
      // A failed read sends the alert with the normal link.
      const launchpad =
        row.chat_type !== "private" &&
        (await opts.opensLaunchpad?.(row.chat_id).catch(() => false)) === true
      const message = {
        chat,
        thread,
        imageKey: p.card.token,
        imageUrl: p.image ? p.card.imageUrl : null,
        html: renderCard(
          p.card,
          await verified("token", p.card.token),
          await handles(p.card.trade ? [p.card.trade.trader] : []),
          await sameName({ address: p.card.token, name: p.card.name, ticker: p.card.ticker }),
          opts.botUsername,
        ),
        reply_markup: alertKeyboard(p.card, {
          linksBase: opts.linksBase,
          chatType: row.chat_type,
          deliveryId: row.id,
          launchpad,
          ...(state ? { state } : {}),
        }),
      }
      if (row.message_id == null) return { ok: true, ...(await opts.images.send(api, message)) }
      const edit = await opts.images.edit(api, {
        ...message,
        messageId: Number(row.message_id),
        photo: row.sent_photo === true,
      })
      return edit.later
        ? { ok: false, kind: "transient", description: "image not fetched yet" }
        : { ok: true, photo: edit.photo }
    } catch (err) {
      return { ok: false, ...classify(err) }
    }
  }
}
