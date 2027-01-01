# Tests

`npm test` runs Vitest against a real, throwaway Postgres. The database's name
must end in `_test`; its schema is dropped and rebuilt from the migrations on
every run.

Start one with Docker:

```bash
docker run -d --name fw-test-pg -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test \
  -e POSTGRES_DB=fw_test -p 54329:5432 --tmpfs /var/lib/postgresql/data postgres:16-alpine
npm test
docker rm -f fw-test-pg
```

Or point `TEST_DATABASE_URL` at any other Postgres database named `*_test`.

A test that calls server actions stands in for `@/auth`, which starts Auth.js:
`vi.mock("@/auth", () => import("@/test/auth"))`. The tools of the Claude and
ChatGPT connector are tested through `callTool` in [`mcp.ts`](mcp.ts), which
runs one as a person with a real connection.
