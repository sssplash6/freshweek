import { mcpEnabled } from "@/lib/mcp/config";
import { answer, failed, preflight, readForm } from "@/lib/mcp/oauth/form";
import { endByToken } from "@/lib/mcp/oauth/grants";
import { notHere } from "@/lib/mcp/oauth/metadata";

// Reads the database on every request; never prerender.
export const dynamic = "force-dynamic";

export function OPTIONS() {
  return mcpEnabled() ? preflight() : notHere();
}

/**
 * An app giving its token back (RFC 7009), as Claude does when somebody
 * disconnects there. Holding the token is what allows ending it, so nothing else
 * is asked. A token nobody knows is answered 200 like any other: it is not in
 * use, which is all that was wanted, and the answer says nothing about it.
 */
export async function POST(request: Request) {
  if (!mcpEnabled()) return notHere();
  const form = await readForm(request);
  if (!form?.token)
    return failed(
      request,
      "invalid_request",
      "Send the token once, as application/x-www-form-urlencoded.",
    );
  await endByToken(form.token, form.client_id ?? null);
  return answer({});
}
