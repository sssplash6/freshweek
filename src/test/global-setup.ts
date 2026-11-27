import { execFileSync } from "node:child_process";
import { Client } from "pg";
import { TEST_DATABASE_URL } from "./db-url";

/**
 * Rebuild the test database from the migrations once per run, so the schema
 * under test is always the migration history — the guarantee `prisma migrate
 * deploy` gives on Render. Refuses any database whose name doesn't end in
 * `_test`, so a mistyped URL can never drop real data.
 */
export default async function setup() {
  const url = TEST_DATABASE_URL;
  const name = new URL(url).pathname.replace(/^\//, "");
  if (!name.endsWith("_test")) {
    throw new Error(
      `Refusing to run tests against "${name}": the test database's name must end in _test.`,
    );
  }
  const client = new Client({ connectionString: url });
  await client.connect();
  await client.query("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  await client.end();
  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: url },
    stdio: "pipe",
  });
}
