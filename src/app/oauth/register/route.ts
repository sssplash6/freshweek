import {
  isJsonContentType,
  readRequestBody,
} from "@modelcontextprotocol/server";

import { mcpEnabled } from "@/lib/mcp/config";
import { answer, failed, preflight } from "@/lib/mcp/oauth/form";
import { notHere } from "@/lib/mcp/oauth/metadata";
import { register } from "@/lib/mcp/oauth/registration";

// The switch and the secret are read on every request, not once at build time.
export const dynamic = "force-dynamic";

/** Several times what any app sends. */
const MAX_BYTES = 16 * 1024;

export function OPTIONS() {
  return mcpEnabled() ? preflight() : notHere();
}

/**
 * Where an app with no client document of its own gets a `client_id` (RFC 7591).
 *
 * Open to anybody, as the RFC means it to be. No session or cookie is looked at,
 * nothing is stored, and what comes back lets the app do one thing: ask a person,
 * who still has to agree on our page.
 *
 * A good registration is never turned away for how many came before it. All that
 * could be counted is the address it came from, which a caller may be able to
 * make up, and which an office, or the servers of one AI app, share: a stranger
 * could keep them all out, to save the work of one signature. Bad ones are
 * counted, since those are refused anyway.
 */
export async function POST(request: Request) {
  if (!mcpEnabled()) return notHere();
  const refused = (description: string) =>
    failed(request, "invalid_client_metadata", description);

  if (!isJsonContentType(request.headers.get("content-type")))
    return refused("Send the client's metadata as application/json.");
  let sent: unknown;
  try {
    const body = await readRequestBody(request, MAX_BYTES);
    if (body.tooLarge) return refused(`That is over ${MAX_BYTES} bytes.`);
    sent = JSON.parse(body.text);
  } catch {
    return refused("The body is not JSON.");
  }

  const result = register(sent);
  if ("error" in result)
    return failed(request, String(result.error), String(result.description));
  return answer(result, 201);
}
