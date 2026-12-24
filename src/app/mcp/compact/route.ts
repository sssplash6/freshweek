import { serveMcp } from "@/lib/mcp/server";

// Reads the token and the database on every request; never prerender.
export const dynamic = "force-dynamic";

/** The MCP connector, with its tools behind four. The token is the gate, and src/lib/mcp/server.ts asks for it first. */
const serve = (request: Request) => serveMcp(request, "compact");

export { serve as GET, serve as POST, serve as DELETE };
