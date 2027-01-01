import { protectedResource } from "@/lib/mcp/oauth/metadata";

// The switch is read on every request, not once at build time.
export const dynamic = "force-dynamic";

/**
 * Which server signs people in to an MCP address (RFC 9728). An app asks at the
 * address with the endpoint's own path on the end first, then at the bare one.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path?: string[] }> },
) {
  const { path = [] } = await params;
  return protectedResource(path.map((part) => `/${part}`).join(""));
}
