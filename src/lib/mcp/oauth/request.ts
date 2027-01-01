import { createHmac, timingSafeEqual } from "node:crypto";

import { mcpOrigin, resourceFrom, SCOPE } from "@/lib/mcp/config";
import { strayState } from "@/lib/mcp/oauth/apps";
import {
  clientFrom,
  refusedClient,
  UNKNOWN_APP,
  WRONG_RETURN,
  type McpClient,
} from "@/lib/mcp/oauth/clients";

/**
 * What an app asked for at /oauth/authorize, checked.
 *
 * The answers come in an order that matters. Until the app and the address it
 * wants to be answered at have both passed, whatever is wrong is said on OUR
 * page: sending it on would make this an open redirect. After that it goes back
 * to the app, as OAuth does.
 */

/**
 * A PKCE challenge made with S256 (RFC 7636 §4.2): the unpadded base64url of a
 * SHA-256, which is always 43 characters. Plain base64 and padding are not it.
 */
const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** Long enough for any app's own bookkeeping; what is longer is never echoed back. */
const MAX_STATE = 2000;

export type AuthorizeRequest = {
  client: McpClient;
  redirectUri: string;
  state: string | null;
  challenge: string;
  resource: string;
  /** Whether it asked to make changes. An app that named no scope asked for all of them. */
  asksToWrite: boolean;
};

export type Checked =
  | { ok: true; request: AuthorizeRequest }
  /** Say it here, on a page. */
  | { ok: false; page: string }
  /** Say it to the app. */
  | { ok: false; redirect: string };

/** A parameter sent once; null when it is missing, blank or sent twice (RFC 6749 §3.1). */
function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 && values[0] !== "" ? values[0] : null;
}

/**
 * The half that needs no lookup, so it can be asked of a stranger: null when the
 * request may go on, else what to say on the page.
 */
export function refusedOutright(params: URLSearchParams): string | null {
  const clientId = single(params, "client_id");
  // Blank is no address on any list, so who is asking is still looked at first.
  const redirectUri = single(params, "redirect_uri") ?? "";
  if (!clientId) return UNKNOWN_APP;
  const refusal = refusedClient(clientId, redirectUri);
  if (refusal) return refusal;
  // Where the page at that address would send the code on to is part of where it goes.
  return strayState(redirectUri, single(params, "state")) ? WRONG_RETURN : null;
}

/** The whole of it, for a person who is signed in and may connect. `userId` is theirs. */
export async function checkAuthorize(
  params: URLSearchParams,
  userId: string,
): Promise<Checked> {
  const refusal = refusedOutright(params);
  if (refusal) return { ok: false, page: refusal };
  const redirectUri = single(params, "redirect_uri")!;
  const client = await clientFrom(
    single(params, "client_id")!,
    redirectUri,
    userId,
  );
  if ("refused" in client) return { ok: false, page: client.refused };

  const state = params.get("state");
  const usableState =
    state !== null &&
    state.length <= MAX_STATE &&
    params.getAll("state").length === 1
      ? state
      : null;
  const back = (error: string, description: string): Checked => ({
    ok: false,
    redirect: answerUrl(redirectUri, {
      error,
      error_description: description,
      state: usableState,
    }),
  });

  if (state !== null && usableState === null)
    return back("invalid_request", "The state is too long or was sent twice.");
  if (single(params, "response_type") !== "code") {
    return back(
      "unsupported_response_type",
      "Only response_type=code is supported.",
    );
  }
  const challenge = single(params, "code_challenge");
  if (
    single(params, "code_challenge_method") !== "S256" ||
    !challenge ||
    !S256_CHALLENGE.test(challenge)
  ) {
    return back(
      "invalid_request",
      "A PKCE code_challenge with code_challenge_method=S256 is required.",
    );
  }
  const asked = single(params, "resource");
  const resource = asked && resourceFrom(asked);
  if (!resource)
    return back(
      "invalid_target",
      "The resource must be this server's MCP address.",
    );

  // Words we don't know are passed over, as OAuth allows: `offline_access` is
  // one, and an app that asks for more than there is should still get what there is.
  const scopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
  const known = scopes.filter(
    (scope) => scope === SCOPE.READ || scope === SCOPE.WRITE,
  );
  return {
    ok: true,
    request: {
      client,
      redirectUri,
      state: usableState,
      challenge,
      resource,
      asksToWrite: known.length === 0 || known.includes(SCOPE.WRITE),
    },
  };
}

/**
 * The app's address with the answer on it. `iss` goes on every one, refusals
 * included: we say in the metadata that it will, and an app that was told so
 * refuses an answer without it (RFC 9207). No address on the list has a query of
 * its own, so this is the whole of it.
 */
export function answerUrl(
  redirectUri: string,
  answer: Record<string, string | null>,
): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(answer))
    if (value !== null) query.set(name, value);
  query.set("iss", mcpOrigin());
  return `${redirectUri}?${query}`;
}

/* ------------------------------------------------------------------ *
 * The form's own proof
 * ------------------------------------------------------------------ */

const FORM_TTL_MS = 30 * 60 * 1000;

/**
 * Proves that Connect was pressed on a page we drew for this person and this
 * request. The browser sends their cookie with a form on any site, so without it
 * another site could press Connect for them. It names the person, so somebody's
 * own token is no use against anybody else, and the request, so agreeing to one
 * app is not agreeing to another.
 */
export function formToken(
  userId: string,
  request: AuthorizeRequest,
  now: number = Date.now(),
): string {
  const until = now + FORM_TTL_MS;
  return `${until}.${sign(userId, request, until)}`;
}

export function formTokenHolds(
  token: string,
  userId: string,
  request: AuthorizeRequest,
  now: number = Date.now(),
): boolean {
  const found = /^(\d{1,16})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!found || Number(found[1]) <= now) return false;
  return timingSafeEqual(
    Buffer.from(found[2]),
    Buffer.from(sign(userId, request, Number(found[1]))),
  );
}

function sign(
  userId: string,
  request: AuthorizeRequest,
  until: number,
): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is not set.");
  const { client, redirectUri, state, challenge, resource, asksToWrite } =
    request;
  const what = JSON.stringify([
    "mcp-consent",
    userId,
    until,
    client.id,
    redirectUri,
    state,
    challenge,
    resource,
    asksToWrite,
  ]);
  return createHmac("sha256", secret).update(what).digest("base64url");
}
