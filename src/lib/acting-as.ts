// Server-only: work the server does in a person's name while they are not
// there. The MCP connector (lib/mcp/run.ts) is the reason it exists: a person's
// own Claude or ChatGPT calls a tool, and the tool runs the ordinary server
// action as them. `auth()` answers with them for the length of `actAs`
// (src/auth.ts), so every gate, notice and rule is the one they would meet on
// the website, and no action had to change.
//
// Only server code can enter this. Nothing a browser sends reaches the store:
// it is set by `actAs` and read by `auth()`. Its one caller is the connector,
// and the id it gives comes from the token it verified, never from anything
// else in the request.

import { AsyncLocalStorage } from "node:async_hooks";

const acting = new AsyncLocalStorage<string>();

/** The user id `actAs` is running as, if any. */
export function actingUserId(): string | undefined {
  return acting.getStore();
}

/** Run `work` as this user: inside it, `auth()` is them. */
export function actAs<T>(userId: string, work: () => Promise<T>): Promise<T> {
  return acting.run(userId, work);
}
