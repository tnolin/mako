import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { afterAll, expect, it } from "vitest"
import type { Sql } from "../src/db"
import { BACKUP_KEY } from "../src/health"
import { resetDb, testDatabaseUrl } from "./helpers/db"

const script = readFileSync(new URL("../scripts/deploy/backup.sh", import.meta.url), "utf8")

type Fail = "pg_dump" | "copyto" | "delete"

/**
 * Runs backup.sh with pg_dump, rclone and psql replaced by programs that record their arguments.
 * The script's fixed backup directory is pointed at a temp folder.
 */
function runBackup(opts: { fail?: Fail } = {}) {
  const root = mkdtempSync(join(tmpdir(), "mako-backup-"))
  const dir = join(root, "dumps")
  const bin = join(root, "bin")
  mkdirSync(dir)
  mkdirSync(bin)
  expect(script.split("/var/backups/mako")).toHaveLength(2)
  writeFileSync(join(root, "backup.sh"), script.replace("/var/backups/mako", dir))
  const log = join(root, "calls.log")
  const stub = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs")
const name = require("node:path").basename(process.argv[1])
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(log)}, JSON.stringify([name, ...args]) + "\\n")
if (name === "pg_dump") process.stdout.write("dump")
if (process.env.FAIL === name || process.env.FAIL === args[0]) process.exit(1)
`
  for (const name of ["pg_dump", "rclone", "psql"]) {
    writeFileSync(join(bin, name), stub)
    chmodSync(join(bin, name), 0o755)
  }
  const run = spawnSync("bash", [join(root, "backup.sh")], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAIL: opts.fail ?? "",
      S3_ENDPOINT: "https://s3.test",
      S3_BUCKET: "bucket",
      S3_ACCESS_KEY_ID: "id",
      S3_SECRET_ACCESS_KEY: "secret",
    },
  })
  let calls: string[][] = []
  try {
    calls = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
  } catch {}
  return {
    status: run.status,
    calls,
    dumps: readdirSync(dir).filter((f) => /^bot-.*\.dump$/.test(f)),
  }
}

let sql: Sql | undefined
afterAll(() => sql?.end())

it("a passing backup records its time once, after the off-site copy and the bucket prune", () => {
  const { status, calls, dumps } = runBackup()
  expect(status).toBe(0)
  expect(calls.map((c) => (c[0] === "rclone" ? `rclone ${c[1]}` : c[0]))).toEqual([
    "pg_dump",
    "rclone copyto",
    "rclone delete",
    "psql",
  ])
  const psql = calls[3]!
  expect(psql.slice(1, 6)).toEqual(["-X", "-d", "ink", "-v", "ON_ERROR_STOP=1"])
  expect(psql[6]).toBe("-c")
  expect(psql[7]).toContain(`'${BACKUP_KEY}'`)
  expect(psql[7]).toContain("on conflict (key) do update")
  expect(dumps).toHaveLength(1)
})

it.each<Fail>(["pg_dump", "copyto", "delete"])(
  "a failing %s leaves psql uncalled and fails the backup",
  (fail) => {
    const { status, calls } = runBackup({ fail })
    expect(status).not.toBe(0)
    expect(calls.map((c) => c[0])).not.toContain("psql")
  },
)

it("the recorded statement sets backup:last_success to the current Unix time", async () => {
  const statement = runBackup().calls.find((c) => c[0] === "psql")![7]!
  sql = await resetDb(testDatabaseUrl())
  const read = async () =>
    Number((await sql!`select value from bot.state where key = ${BACKUP_KEY}`)[0]!.value)
  await sql.unsafe(statement)
  const first = await read()
  await sleep(1100)
  await sql.unsafe(statement)
  const second = await read()
  expect(Math.abs(second - Math.floor(Date.now() / 1000))).toBeLessThan(5)
  expect(second).toBeGreaterThan(first)
})
