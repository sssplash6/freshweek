import { mcpEnabled, resourceFrom } from "@/lib/mcp/config";
import {
  answer,
  failed,
  preflight,
  readForm,
  refusal,
  slowDown,
} from "@/lib/mcp/oauth/form";
import { redeemAuthCode, refreshTokens } from "@/lib/mcp/oauth/grants";
import { notHere } from "@/lib/mcp/oauth/metadata";

// Reads the database on every request; never prerender.
export const dynamic = "force-dynamic";

/** RFC 7636 §4.1. Checked before the code is touched, so a verifier that could never match costs nothing. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export function OPTIONS() {
  return mcpEnabled() ? preflight() : notHere();
}

/**
 * Trades a code, or a refresh token, for a pair of tokens.
 *
 * There is no session to check and no cookie is read: the code with its
 * verifier, or the refresh token, is the whole credential. The apps are public
 * clients, so `client_id` only has to be the one the code was made for.
 *
 * A token that is no good is `invalid_grant` with a 400, whatever is wrong with
 * it and however many came before it. That exact answer is what makes an app ask
 * the person to connect again, so it is never "slow down" instead. That is said
 * only of a token that is good, by an app that renews it over and over.
 */
export async function POST(request: Request) {
  if (!mcpEnabled()) return notHere();
  const refused = (error: string, description: string) =>
    failed(request, error, description);

  const form = await readForm(request);
  if (!form)
    return refused(
      "invalid_request",
      "Send the fields once each, as application/x-www-form-urlencoded.",
    );
  const {
    grant_type,
    client_id,
    code,
    code_verifier,
    redirect_uri,
    refresh_token,
    resource: asked,
  } = form;
  if (!client_id) return refused("invalid_request", "client_id is required.");

  const resource = asked === undefined ? null : resourceFrom(asked);
  if (asked !== undefined && resource === null)
    return refused(
      "invalid_target",
      "The resource must be this server's MCP address.",
    );

  let result;
  if (grant_type === "authorization_code") {
    if (!code || !redirect_uri || !code_verifier) {
      return refused(
        "invalid_request",
        "code, redirect_uri and code_verifier are required.",
      );
    }
    if (!VERIFIER.test(code_verifier))
      return refused("invalid_request", "The code_verifier is malformed.");
    result = await redeemAuthCode({
      code,
      clientId: client_id,
      redirectUri: redirect_uri,
      verifier: code_verifier,
      resource,
    });
  } else if (grant_type === "refresh_token") {
    if (!refresh_token)
      return refused("invalid_request", "refresh_token is required.");
    result = await refreshTokens({
      refreshToken: refresh_token,
      clientId: client_id,
      resource,
    });
  } else {
    return refused(
      "unsupported_grant_type",
      "Use authorization_code or refresh_token.",
    );
  }

  if ("error" in result) {
    if (result.error === "slow_down") return slowDown();
    return refusal(
      result.error,
      result.error === "invalid_target"
        ? "That was issued for this server's other MCP address."
        : "Connect again to get a new one.",
    );
  }
  return answer({
    access_token: result.accessToken,
    token_type: "Bearer",
    expires_in: result.expiresIn,
    refresh_token: result.refreshToken,
    scope: result.scope,
  });
}
