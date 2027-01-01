import { authorizationServer } from "@/lib/mcp/oauth/metadata";

// The switch is read on every request, not once at build time.
export const dynamic = "force-dynamic";

/** How to sign a person in to the MCP connector (RFC 8414). */
export function GET() {
  return authorizationServer();
}
