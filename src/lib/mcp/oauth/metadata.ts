import {
  mcpEnabled,
  mcpOrigin,
  resourceFrom,
  resourceUrl,
  SCOPE,
} from "@/lib/mcp/config";

/**
 * The public documents an AI app reads before it asks anybody anything: which
 * server signs people in, and how. No session, no database, the same for all.
 */

/** Read by browsers on other sites as well as by servers, and the same to everyone. */
export const OPEN_CORS = { "Access-Control-Allow-Origin": "*" };

export const notHere = () => new Response("Not found.", { status: 404 });

function document(body: unknown): Response {
  return Response.json(body, {
    headers: { ...OPEN_CORS, "Cache-Control": "public, max-age=300" },
  });
}

/** RFC 9728. `path` is what follows the well-known name: nothing, `/mcp` or `/mcp/compact`. */
export function protectedResource(path: string): Response {
  if (!mcpEnabled()) return notHere();
  // The bare address is the first place some apps look, and the full list is
  // what they were given.
  const resource =
    path === "" ? resourceUrl("full") : resourceFrom(`${mcpOrigin()}${path}`);
  if (!resource) return notHere();
  return document({
    resource,
    authorization_servers: [mcpOrigin()],
    // Not `offline_access`: it is a word for the sign-in server, below.
    scopes_supported: [SCOPE.READ, SCOPE.WRITE],
    bearer_methods_supported: ["header"],
    resource_name: "FreshWeek",
  });
}

/** RFC 8414, and the same answer at OpenID's address for apps that try only that. */
export function authorizationServer(): Response {
  if (!mcpEnabled()) return notHere();
  const origin = mcpOrigin();
  return document({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    // For an app with no document of its own. One that has both uses its document.
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    // Claude uses its own document as its id only when it sees both of these.
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    // `offline_access` is what makes Claude ask for a refresh token. One is
    // issued either way.
    scopes_supported: [SCOPE.READ, SCOPE.WRITE, "offline_access"],
  });
}
