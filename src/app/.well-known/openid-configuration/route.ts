import { authorizationServer } from "@/lib/mcp/oauth/metadata";

// The switch is read on every request, not once at build time.
export const dynamic = "force-dynamic";

/** The same document as oauth-authorization-server, for an app that looks only here. */
export function GET() {
  return authorizationServer();
}
