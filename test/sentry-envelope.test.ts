import * as Sentry from "@sentry/node"
import { afterEach, describe, expect, it } from "vitest"
import { initSentry } from "../src/sentry"

type SentEvent = {
  message?: string
  logentry?: { message?: string }
  exception?: { values?: { type?: string; value?: string; mechanism?: { type?: string } }[] }
  level?: string
  fingerprint?: string[]
  tags?: Record<string, string>
}

/** Runs the real SDK with a transport that keeps the event items it would have sent. */
function realReporter() {
  const sent: SentEvent[] = []
  const sdk = {
    ...Sentry,
    init: (o?: Sentry.NodeOptions) =>
      Sentry.init({
        ...o,
        dsn: "https://public@sentry.invalid/1",
        defaultIntegrations: false,
        integrations: [],
        transport: () => ({
          send: async (envelope) => {
            for (const item of envelope[1]) {
              if (item[0].type === "event") sent.push(item[1] as SentEvent)
            }
            return {}
          },
          flush: async () => true,
        }),
      }),
  }
  return { reporter: initSentry({ SENTRY_DSN: "https://public@sentry.invalid/1" }, sdk), sent }
}

afterEach(() => Sentry.close())

describe("events as sent to Sentry", () => {
  // The SDK attaches a stack trace to messages by default, which becomes a synthetic exception
  // and titles the issue after the calling frame instead of the message.
  it("sends a health event as a plain message, with no synthetic exception", async () => {
    const { reporter, sent } = realReporter()
    reporter.event({
      level: "info",
      message: "Health: no alert sent in 24 hours\nlast day: 3 events",
      fingerprint: ["health", "quiet", "1"],
      tags: { check: "quiet", kind: "quiet" },
    })
    await reporter.flush(2000)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.exception).toBeUndefined()
    expect(sent[0]!.message).toBe("Health: no alert sent in 24 hours\nlast day: 3 events")
    expect(sent[0]!.level).toBe("info")
    expect(sent[0]!.fingerprint).toEqual(["health", "quiet", "1"])
    expect(sent[0]!.tags).toMatchObject({ check: "quiet", kind: "quiet" })
  })

  it("sends a price note as a plain message", async () => {
    const { reporter, sent } = realReporter()
    reporter.message("xStock/USD price unavailable for 30 minutes")
    await reporter.flush(2000)
    expect(sent[0]!.exception).toBeUndefined()
    expect(sent[0]!.message).toBe("xStock/USD price unavailable for 30 minutes")
  })

  it("keeps the exception of a captured error", async () => {
    const { reporter, sent } = realReporter()
    reporter.capture(new TypeError("boom"))
    await reporter.flush(2000)
    const ex = sent[0]!.exception?.values?.[0]
    expect(ex?.type).toBe("TypeError")
    expect(ex?.value).toBe("boom")
  })
})
