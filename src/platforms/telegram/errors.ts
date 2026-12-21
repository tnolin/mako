import { GrammyError, HttpError } from "grammy"

export type FailureKind =
  | "retry_after"
  | "transient"
  | "blocked"
  | "removed"
  | "rights"
  | "topic"
  | "media"
  | "not_modified"
  | "migrated"
  | "other"

export type Failure = {
  kind: FailureKind
  description: string
  retryAfter?: number
  migrateTo?: number
}

/** Telegram's descriptions are the only signal for most failures; this table is the contract, tested case by case. */
const TABLE: [RegExp, FailureKind][] = [
  [/message is not modified/i, "not_modified"],
  [
    /bot was blocked by the user|user is deactivated|bot can't initiate conversation|bot can't send messages to bots/i,
    "blocked",
  ],
  [
    /bot was kicked|bot is not a member|chat not found|CHANNEL_PRIVATE|chat was deleted/i,
    "removed",
  ],
  [
    /not enough rights|CHAT_WRITE_FORBIDDEN|CHAT_SEND_\w+_FORBIDDEN|CHAT_RESTRICTED|CHAT_ADMIN_REQUIRED|need administrator rights|have no rights to send/i,
    "rights",
  ],
  [/TOPIC_CLOSED|TOPIC_DELETED|message thread not found/i, "topic"],
  [
    /wrong file identifier|failed to get HTTP URL content|wrong type of the web page content|IMAGE_PROCESS_FAILED|PHOTO_INVALID|WEBPAGE_MEDIA_EMPTY|wrong remote file/i,
    "media",
  ],
]

export function classify(err: unknown): Failure {
  if (err instanceof GrammyError) {
    const description = err.description
    if (err.error_code === 429)
      return { kind: "retry_after", description, retryAfter: err.parameters.retry_after ?? 5 }
    if (err.parameters.migrate_to_chat_id) {
      return { kind: "migrated", description, migrateTo: err.parameters.migrate_to_chat_id }
    }
    for (const [re, kind] of TABLE) if (re.test(description)) return { kind, description }
    if (err.error_code >= 500) return { kind: "transient", description }
    return { kind: "other", description }
  }
  if (err instanceof HttpError) return { kind: "transient", description: err.message }
  return { kind: "other", description: err instanceof Error ? err.message : String(err) }
}

/**
 * Whether Telegram refused a photo request because of the image itself. A format it cannot show as a photo (SVG, GIF
 * or video) can come back as a description outside the media list, so `other` counts. Anything about the recipient
 * or the rate limit does not.
 */
export const imageRejected = (err: unknown): boolean => {
  const kind = classify(err).kind
  return kind === "media" || kind === "other"
}

/**
 * Tries each image in turn and returns whether one was sent. A rejection because of the image moves on to the next;
 * every other failure is thrown for the caller to classify.
 */
export async function sendFirstPhoto(
  images: (string | undefined)[],
  send: (image: string) => Promise<unknown>,
): Promise<boolean> {
  for (const image of images) {
    if (!image) continue
    try {
      await send(image)
      return true
    } catch (err) {
      if (!imageRejected(err)) throw err
    }
  }
  return false
}
