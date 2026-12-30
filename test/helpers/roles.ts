import { readFileSync } from "node:fs"
import { connect, type Sql } from "../../src/db"

// Roles belong to the whole server, so each test worker has its own.
const ROLE = `mako_test_${process.env.VITEST_POOL_ID}`

const GRANTS = readFileSync(
  new URL("../../scripts/deploy/grants.sql", import.meta.url),
  "utf8",
).replaceAll(" mako;", ` ${ROLE};`)

/** A connection that logs in as this worker's test role, a role with exactly the production grants. */
export async function connectAsBotRole(adminSql: Sql, url: string): Promise<Sql> {
  await adminSql.unsafe(`
    do $$ begin
      if exists (select from pg_roles where rolname = '${ROLE}') then
        execute 'drop owned by ${ROLE}'; execute 'drop role ${ROLE}';
      end if;
    end $$`)
  await adminSql.unsafe(`create role ${ROLE} login password '${ROLE}'`)
  await adminSql.unsafe(GRANTS)
  // In production `mako` owns the bot schema; here the test superuser created it.
  await adminSql.unsafe(
    `grant usage on schema bot to ${ROLE}; grant all on all tables in schema bot to ${ROLE}; grant all on all sequences in schema bot to ${ROLE}`,
  )
  const u = new URL(url)
  u.username = ROLE
  u.password = ROLE
  return connect(u.href)
}
