import { readRequestBody } from "@modelcontextprotocol/server";

import { take } from "@/lib/mcp/limits";
import { OPEN_CORS } from "@/lib/mcp/oauth/metadata";

/**
 * What /oauth/token and /oauth/revoke have in common: a form in, JSON out, no
 * cookie looked at, and an answer nobody keeps. /oauth/register answers the same
 * way, though what comes in there is JSON.
 */

const NO_STORE = {
  ...OPEN_CORS,
  "Cache-Control": "no-store",
  Pragma: "no-cache",
};

export const answer = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: NO_STORE });

/** An OAuth refusal: a word from RFC 6749, and a sentence for whoever reads the app's log. */
export const refusal = (
  error: string,
  description: string,
  status = 400,
): Response => answer({ error, error_description: description }, status);

/** Asked by a browser before it posts from another site. No credentials are allowed, so there is nothing to lose. */
export const preflight = (): Response =>
  new Response(null, {
    status: 204,
    headers: {
      ...OPEN_CORS,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, MCP-Protocol-Version",
      "Access-Control-Max-Age": "3600",
    },
  });

const MAX_FORM_BYTES = 16_000;

/** The form's fields, or null when it is not a form, is absurdly long, or says one thing twice. */
export async function readForm(
  request: Request,
): Promise<Record<string, string> | null> {
  const type = (request.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return null;
  // Stops reading at the limit, whatever length was declared or left out: the
  // addresses that use this are open to strangers.
  const body = await readRequestBody(request, MAX_FORM_BYTES).catch(() => null);
  if (!body || body.tooLarge) return null;
  const fields: Record<string, string> = Object.create(null);
  for (const [name, value] of new URLSearchParams(body.text)) {
    if (name in fields) return null;
    // A field left blank is a field left out (RFC 6749 §3.2).
    if (value !== "") fields[name] = value;
  }
  return fields;
}

/**
 * Who a request came from: the LAST address in X-Forwarded-For, which is the one
 * the proxy in front of us wrote. Everything before it came with the request, so
 * a caller can put any address there, somebody else's included.
 *
 * If that proxy turns out to write an address of its own, everybody shares one
 * count. That costs nobody a connection, because of the rule in `failed`.
 */
const addressOf = (request: Request): string =>
  (request.headers.get("x-forwarded-for") ?? "")
    .split(",")
    .at(-1)!
    .trim()
    .slice(0, 64) || "unknown";

/**
 * Refuses a request that is not one we can read, and counts it.
 *
 * Only for a request that is malformed, whoever sent it. A code or token that is
 * no good is answered `refusal`, whatever this has counted: `invalid_grant` is
 * what makes an app ask its person to connect again, and everybody's Claude
 * comes from a few addresses, so sixty bad requests a minute from anyone would
 * leave the rest being told to wait instead. The count only keeps the noise
 * down; what stops a guess is that a token is 256 random bits.
 */
export function failed(
  request: Request,
  error: string,
  description: string,
): Response {
  if (take("failures", addressOf(request))) return refusal(error, description);
  return slowDown();
}

/** Too many, of what would otherwise be read or done. */
export function slowDown(): Response {
  const slow = refusal(
    "slow_down",
    "Too many requests. Try again in a minute.",
    429,
  );
  slow.headers.set("Retry-After", "60");
  return slow;
}
