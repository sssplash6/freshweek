/**
 * Where the MCP connector lives, and whether it is on.
 *
 * The connector lets a person use FreshWeek from their own Claude or ChatGPT.
 * One switch turns all of it on: `MCP_ENABLED` must be exactly "1". With
 * anything else every address of it answers 404, so a deploy that carries this
 * code and not the variable has nothing new to reach.
 *
 * Nothing server-only and no database here: the proxy reads this file too.
 */

export function mcpEnabled(): boolean {
  return process.env.MCP_ENABLED === "1";
}

/**
 * The site's own address, scheme and host only. It is the OAuth issuer, and a
 * client throws the metadata away unless the issuer is letter for letter the
 * address it asked, so there is never a slash on the end.
 *
 * `MCP_ORIGIN` is for a site whose AUTH_URL is not the address it answers on but
 * one that redirects there, which an app does not follow. Blank means AUTH_URL.
 */
export function mcpOrigin(): string {
  return new URL(
    process.env.MCP_ORIGIN || process.env.AUTH_URL || "http://localhost:3000",
  ).origin;
}

/**
 * The two addresses an app can be given. The same tools are behind both: "full"
 * lists every one, "compact" lists four that find and run the rest, for an app
 * that copes badly with a long list. A token opens the one it was made for.
 */
export type McpMode = "full" | "compact";

export const MCP_PATHS: Record<McpMode, string> = {
  full: "/mcp",
  compact: "/mcp/compact",
};

export function resourceUrl(mode: McpMode): string {
  return `${mcpOrigin()}${MCP_PATHS[mode]}`;
}

/**
 * Which of our two addresses `raw` names, written the way we write it, or null.
 *
 * Compared after parsing, because the address an app sends back is the one a
 * person typed: a capital in the host, a default port or a slash on the end is
 * still this server. A query or a fragment is not, and neither is a stranger.
 */
export function resourceFrom(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.search || url.hash || url.username || url.password) return null;
  const asked = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  return (
    [resourceUrl("full"), resourceUrl("compact")].find(
      (ours) => ours === asked,
    ) ?? null
  );
}

/**
 * The page the staff's Telegram bot has people sent back to. Only the bot's
 * (telegram.ts): no other app may name it, and the bot may name nothing else.
 */
export const TELEGRAM_PATH = "/connect/telegram";

/** What a grant may do. `write` is never held without `read`. */
export const SCOPE = { READ: "read", WRITE: "write" } as const;

/**
 * The three documents an app reads first. Only these: `/.well-known` is shared
 * with whatever else the site may one day be asked for there.
 */
export const MCP_DOCUMENTS = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-authorization-server",
  "/.well-known/openid-configuration",
];

/** Every path the switch governs. The proxy's `matcher` names them too (src/proxy.ts). */
export function isMcpPath(pathname: string): boolean {
  return ["/mcp", "/oauth", "/connect", ...MCP_DOCUMENTS].some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );
}

/**
 * The ones among them that must never be answered with a redirect to sign in
 * (src/proxy.ts): those an app's server calls and not a person's browser, and
 * the Telegram bot's page, whose address holds a code.
 */
export function isOpenPath(pathname: string): boolean {
  return (
    pathname === TELEGRAM_PATH ||
    (isMcpPath(pathname) &&
      pathname !== "/connect" &&
      !pathname.startsWith("/connect/"))
  );
}
