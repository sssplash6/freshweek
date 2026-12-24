import {
  NextResponse,
  type NextFetchEvent,
  type NextMiddleware,
  type NextRequest,
} from "next/server";
import NextAuth from "next-auth";
import { authConfig } from "@/auth.config";
import { isMcpPath, isOpenPath, mcpEnabled } from "@/lib/mcp/config";

// Next.js 16 renamed `middleware` to `proxy` (runs on the Node.js runtime).
// Use the edge-safe Auth.js config (no Prisma adapter) for route protection.
const { auth } = NextAuth(authConfig);

/**
 * Route protection is Auth.js's (`authorized` in src/auth.config.ts), except at
 * the addresses of the Claude and ChatGPT connector (src/lib/mcp):
 *
 * - While it is off (MCP_ENABLED) they do not exist, for everybody and before
 *   anything else is asked. Done here and not by the page, because a page's
 *   notFound() arrives after its loading screen has already answered 200. Any
 *   path with no route behind it is a real 404.
 * - The ones an app's server calls (/mcp, /oauth, /.well-known) never pass
 *   through Auth.js. The app has no cookie to bring and reads a redirect to
 *   /signin as a broken server: /mcp answers it 401 itself, and /oauth/token
 *   checks the code or token it was sent. /oauth/authorize is the one a person
 *   opens, and it sends them to sign in itself, so that an app we don't know is
 *   turned away before anybody is asked for their password.
 * - Nor does /connect/telegram. It only passes on the code in its own address,
 *   for whoever opens it, so there is nobody to look up.
 *
 * /connect, the page about all this, is an ordinary page with its own check.
 */
export default function proxy(req: NextRequest, event: NextFetchEvent) {
  const { pathname } = req.nextUrl;
  if (isMcpPath(pathname) && !mcpEnabled()) {
    return NextResponse.rewrite(new URL("/no-such-page", req.nextUrl));
  }
  if (isOpenPath(pathname)) return NextResponse.next();
  // Called as Next would call it, which is one of the ways `auth` can be used
  // and the one its types leave out.
  return (auth as unknown as NextMiddleware)(req, event);
}

export const config = {
  // Run on everything except Next internals, the auth API, and static assets.
  matcher: ["/((?!api/auth|_next/static|_next/image|favicon.ico).*)"],
};
