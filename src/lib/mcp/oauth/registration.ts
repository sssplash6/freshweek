import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";

import { mcpOrigin } from "@/lib/mcp/config";
import { allowedRedirect, isLoopback } from "@/lib/mcp/oauth/apps";
import { claimedName } from "@/lib/mcp/oauth/claimed-name";

/**
 * Registration (RFC 7591), for an app that has no document of its own to show.
 *
 * NOTHING IS STORED. The `client_id` an app is given is itself the record: when
 * it was made, what the app calls itself and where it may be sent back to, signed
 * with a key only this server has. So anybody may register, as the RFC means them
 * to, and there is no table a stranger could fill and nothing to clean up.
 *
 * It lets nobody do more than the list already allows: every address has to be
 * one of the apps' own (apps.ts) or a program on the person's computer. The name
 * is the app's word for itself, and the consent page shows it as that.
 *
 * What it costs: one registration cannot be taken back before its time. Taking an
 * app off the list stops all of its, since the addresses are held to the list
 * again each time. A new AUTH_SECRET ends every registration; connections
 * already made go on, because the token address compares the id and no more.
 */

/** After this many days an app has to register again before it can ask anybody anew. */
export const REGISTRATION_DAYS = 90;

/** The number goes up when what is inside changes. */
const PREFIX = "reg1.";

/** The id travels in an address, through the sign-in and back, where there is room for about 4,000 characters in all. */
const MAX_ID = 1_500;
const MAX_REDIRECTS = 10;
const MAX_REDIRECT = 300;

const SECOND = 1000;
const DAY = 24 * 60 * 60 * SECOND;

export type Registration = {
  issuedAt: number;
  name: string | null;
  redirectUris: string[];
};

/** Whether an id is written as one of these. Whether it IS one, `readRegistration` says. */
export const looksRegistered = (id: string): boolean => id.startsWith(PREFIX);

/** Where a registered app may have a person sent back to. */
export const registrable = (uri: string): boolean =>
  allowedRedirect(uri) || isLoopback(uri);

/**
 * A key for this and nothing else, so no signature made anywhere else in the app
 * can pass for one of these. The site's address is signed too: the same secret
 * on another copy of the site makes ids that are strangers here.
 */
function seal(record: string): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is not set.");
  const key = Buffer.from(
    hkdfSync("sha256", secret, "", "mcp client registration", 32),
  );
  return createHmac("sha256", key)
    .update(`${PREFIX}${mcpOrigin()} ${record}`)
    .digest("base64url");
}

/** The id's record; "expired" when it was ours and is too old; null when we never made it. */
export function readRegistration(
  id: string,
  now: number = Date.now(),
): Registration | "expired" | null {
  if (id.length > MAX_ID) return null;
  const found = /^reg1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(id);
  // As text and not as bytes, so there is one way to write each id.
  if (
    !found ||
    !timingSafeEqual(Buffer.from(found[2]), Buffer.from(seal(found[1])))
  )
    return null;
  const [seconds, name, redirectUris] = JSON.parse(
    Buffer.from(found[1], "base64url").toString("utf8"),
  ) as [number, string | null, string[]];
  const issuedAt = seconds * SECOND;
  return now - issuedAt >= REGISTRATION_DAYS * DAY
    ? "expired"
    : { issuedAt, name, redirectUris };
}

type Refused = {
  error: "invalid_redirect_uri" | "invalid_client_metadata";
  description: string;
};

const isWords = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((one) => typeof one === "string");

/**
 * Registers an app from what it sent, or says why not in the RFC's words.
 *
 * The answer holds what was registered, which is not always what was asked: the
 * RFC lets a server settle that. Fields it does not use are passed over.
 */
export function register(
  sent: unknown,
  now: number = Date.now(),
): Record<string, unknown> | Refused {
  const bad = (description: string): Refused => ({
    error: "invalid_client_metadata",
    description,
  });
  if (typeof sent !== "object" || sent === null || Array.isArray(sent))
    return bad("Send the client's metadata as one JSON object.");
  const {
    redirect_uris,
    client_name,
    token_endpoint_auth_method,
    grant_types,
    response_types,
  } = sent as Record<string, unknown>;

  if (!isWords(redirect_uris) || redirect_uris.length === 0) {
    return {
      error: "invalid_redirect_uri",
      description: "redirect_uris is required: a list of addresses.",
    };
  }
  if (redirect_uris.length > MAX_REDIRECTS)
    return {
      error: "invalid_redirect_uri",
      description: `At most ${MAX_REDIRECTS} redirect_uris.`,
    };
  // Every one. An app that slips a stranger's address in beside a good one gets nothing.
  if (
    !redirect_uris.every(
      (uri) => uri.length <= MAX_REDIRECT && registrable(uri),
    )
  ) {
    return {
      error: "invalid_redirect_uri",
      description:
        "Every redirect_uri must be a loopback address (http://127.0.0.1/... with no query) or one of an app this server knows.",
    };
  }
  // Left out, the RFC reads it as a method with a secret. There are no secrets
  // here, so it is registered as "none" and the answer says so.
  if (
    token_endpoint_auth_method !== undefined &&
    token_endpoint_auth_method !== "none"
  ) {
    return bad("Only public clients: token_endpoint_auth_method must be none.");
  }
  if (
    grant_types !== undefined &&
    !(isWords(grant_types) && grant_types.includes("authorization_code"))
  ) {
    return bad("grant_types must include authorization_code.");
  }
  if (
    response_types !== undefined &&
    !(isWords(response_types) && response_types.includes("code"))
  ) {
    return bad("response_types must include code.");
  }
  if (client_name !== undefined && typeof client_name !== "string")
    return bad("client_name must be text.");

  const name = claimedName(client_name);
  const redirectUris = [...new Set(redirect_uris)];
  const seconds = Math.floor(now / SECOND);
  const record = Buffer.from(
    JSON.stringify([seconds, name, redirectUris]),
  ).toString("base64url");
  const id = `${PREFIX}${record}.${seal(record)}`;
  if (id.length > MAX_ID)
    return bad(
      "That is too much to register: send fewer or shorter redirect_uris.",
    );
  return {
    client_id: id,
    client_id_issued_at: seconds,
    ...(name ? { client_name: name } : {}),
    redirect_uris: redirectUris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}
