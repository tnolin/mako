import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestProject } from "vitest/node"

const EXIT_EVENTS = ["exit", "beforeExit"] as const

declare module "vitest" {
  export interface ProvidedContext {
    databaseUrl: string
  }
}

// CI sets TEST_DATABASE_URL (postgres service container). Locally we start a throwaway Postgres.
// DATABASE_URL is the runtime database and is never used here: tests drop the `bot` and `indexer` schemas.
export default async function setup(project: TestProject) {
  const url = process.env.TEST_DATABASE_URL || undefined
  if (url) {
    project.provide("databaseUrl", url)
    return
  }
  // embedded-postgres registers `exit` and `beforeExit` hooks; the latter calls process.exit(0),
  // which would replace the non-zero exit code vitest sets for failing tests. Both are dropped
  // once teardown has stopped the database. Its signal hooks stay.
  const hooksBefore = EXIT_EVENTS.map((e) => new Set<() => void>(process.listeners(e)))
  const { default: EmbeddedPostgres } = await import("embedded-postgres")
  const port = 54330
  const pg = new EmbeddedPostgres({
    databaseDir: mkdtempSync(join(tmpdir(), "mako-pg-")),
    user: "ink",
    password: "ink",
    port,
    persistent: false,
  })
  await pg.initialise()
  await pg.start()
  await pg.createDatabase("mako_test")
  project.provide("databaseUrl", `postgres://ink:ink@localhost:${port}/mako_test`)
  return async () => {
    await pg.stop()
    EXIT_EVENTS.forEach((event, i) => {
      for (const hook of process.listeners(event)) {
        if (!hooksBefore[i]!.has(hook)) process.off(event, hook)
      }
    })
  }
}
