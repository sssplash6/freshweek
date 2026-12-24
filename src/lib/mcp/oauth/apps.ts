import { TELEGRAM_PATH, type McpMode } from "@/lib/mcp/config";

/**
 * The AI apps this connector knows. This list is the only place that names one:
 * who may ask to connect (clients.ts), where a person may be sent back to, whose
 * pages may call /mcp (server.ts) and what /connect says all read it. Adding an
 * app is one entry here, and DEVELOPMENT.md says what to check first.
 *
 * Every address is one the app's maker publishes or its own program uses, written
 * out whole. An app that is given an address of its own for each connection, on
 * a host it shares with strangers, cannot be listed: allowing the host would
 * allow the strangers.
 */

/** Where an app may have a person sent back to. */
type Return =
  /** This address, letter for letter. */
  | string
  /** This, and one more part of the path: one for each connection. */
  | { startsWith: string }
  | HandsOn
  /** A program on the person's own computer, on whatever port was free. */
  | { on: readonly Loopback[]; path: string };

/**
 * A page of its maker's that passes the person, and the code, on to a program on
 * their own computer. The consent page treats it as that program and not as a
 * website.
 *
 * Some of these pages go wherever the app's `state` tells them to. `onTo` is for
 * those: how that has to begin, so that the code can only reach the app itself.
 */
type HandsOn = { via: string; onTo?: readonly string[] };

type Loopback = "localhost" | "127.0.0.1" | "[::1]";

export type AiApp = {
  name: string;
  /**
   * The documents it describes itself with, whose address is its `client_id`.
   * One that ends in "/" stands for everything under it. Left out, the app
   * registers at /oauth/register instead.
   */
  documents?: readonly string[];
  returns: readonly Return[];
  /** Which address to give it: "compact" for one that copes badly with a long list of tools. */
  address: McpMode;
  /** What a person needs before it can take a connector, when that is known. */
  needs?: string;
};

/** The addresses its two editions open themselves by. */
const VS_CODE = ["vscode://", "vscode-insiders://"] as const;

export const AI_APPS: readonly AiApp[] = [
  {
    name: "Claude",
    documents: ["https://claude.ai/oauth/", "https://claude.com/oauth/"],
    returns: [
      "https://claude.ai/api/mcp/auth_callback",
      { on: ["localhost", "127.0.0.1"], path: "/callback" },
    ],
    address: "full",
  },
  {
    name: "ChatGPT",
    documents: ["https://chatgpt.com/oauth/"],
    returns: [
      "https://chatgpt.com/connector_platform_oauth_redirect",
      // Its older form, one for each connection.
      { startsWith: "https://chatgpt.com/connector/oauth/" },
      { on: ["localhost", "127.0.0.1"], path: "/callback" },
    ],
    address: "full",
  },
  {
    name: "Perplexity",
    documents: ["https://www.perplexity.ai/.well-known/mcp-client.json"],
    returns: [
      "https://www.perplexity.ai/rest/connections/oauth_callback",
      "https://enterprise.perplexity.ai/rest/connections/oauth_callback",
    ],
    address: "full",
    needs: "a Pro or Max plan",
  },
  {
    name: "Grok",
    returns: [
      "https://grok.com/connectors-oauth-exchange-code/",
      { on: ["127.0.0.1"], path: "/callback" },
    ],
    address: "full",
  },
  {
    name: "Mistral Vibe",
    returns: [
      "https://callback.mistral.ai/v1/integrations_auth/oauth2_callback",
      { on: ["127.0.0.1"], path: "/callback" },
    ],
    address: "full",
  },
  {
    name: "Gemini CLI",
    returns: [{ on: ["localhost"], path: "/oauth/callback" }],
    address: "full",
    needs: "an API key",
  },
  {
    name: "Antigravity",
    documents: ["https://antigravity.google/oauth/client-metadata.json"],
    returns: [
      // One address for its app, its command line and its editor.
      { via: "https://antigravity.google/oauth-callback" },
      "https://antigravity.google.com/oauth/callback",
    ],
    address: "full",
  },
  {
    name: "Zed",
    documents: ["https://zed.dev/oauth/client-metadata.json"],
    returns: [{ on: ["127.0.0.1"], path: "/callback" }],
    address: "full",
  },
  {
    // Users report that it stops at a number of tools well below ours.
    name: "Cursor",
    documents: ["https://cursor.com/oauth/mcp-client.json"],
    returns: [
      "https://www.cursor.com/agents/mcp/oauth/callback",
      { on: ["localhost"], path: "/callback" },
    ],
    address: "compact",
  },
  {
    // Takes 128 tools at most in one request. In a browser it would have itself
    // sent to a website in `state`, which cannot be told from a stranger's, so
    // only the program on a computer gets in.
    name: "VS Code",
    documents: ["https://vscode.dev/oauth/client-metadata.json"],
    returns: [
      { via: "https://vscode.dev/redirect", onTo: VS_CODE },
      { via: "https://insiders.vscode.dev/redirect", onTo: VS_CODE },
      { on: ["127.0.0.1"], path: "/" },
    ],
    address: "compact",
  },
  {
    // Its makers advise 50 tools at most.
    name: "goose",
    documents: ["https://goose-docs.ai/oauth/client-metadata.json"],
    returns: [{ on: ["127.0.0.1", "[::1]"], path: "/oauth_callback" }],
    address: "compact",
  },
  {
    // Runs models on the person's computer, where a long list leaves little room for anything else.
    name: "LM Studio",
    returns: [{ on: ["127.0.0.1"], path: "/mcp-oauth-callback" }],
    address: "compact",
  },
];

/* ------------------------------------------------------------------ *
 * Reading the list
 * ------------------------------------------------------------------ */

const LOOPBACK =
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?(\/[A-Za-z0-9._~/-]*)$/;

/**
 * Which computer and path a loopback address names, or null when it is not one.
 *
 * Matched as text and strictly: no other spelling of the same computer, no
 * query, nothing encoded, and no path that a browser would read as another one.
 * The staff bot's page is not a program, though on a developer's machine it is
 * at a loopback address too.
 */
export function loopback(uri: string): { host: string; path: string } | null {
  const found = LOOPBACK.exec(uri);
  if (!found || Number(found[2] ?? 80) > 65535) return null;
  const [, host, , path] = found;
  if (
    path.includes("//") ||
    path.split("/").some((part) => part === "." || part === "..")
  )
    return null;
  if (path === TELEGRAM_PATH || path.startsWith(`${TELEGRAM_PATH}/`))
    return null;
  return { host, path };
}

export const isLoopback = (uri: string): boolean => loopback(uri) !== null;

const handsOn = (uri: string): HandsOn | undefined =>
  AI_APPS.flatMap((app) => app.returns).find(
    (to): to is HandsOn =>
      typeof to === "object" && "via" in to && to.via === uri,
  );

/** Whether the code ends up with a program on the person's own computer, straight away or by way of its maker's page. */
export const goesToProgram = (uri: string): boolean =>
  isLoopback(uri) || handsOn(uri) !== undefined;

/** Whether the page at `uri` would pass the code on to somewhere `state` names that is not the app itself. */
export function strayState(uri: string, state: string | null): boolean {
  const onTo = handsOn(uri)?.onTo;
  return onTo !== undefined && !onTo.some((start) => state?.startsWith(start));
}

const ONE_PART = /^[A-Za-z0-9_-]+$/;

/** Whether an app on the list goes back to this address. */
export function allowedRedirect(uri: string): boolean {
  const local = loopback(uri);
  return AI_APPS.some(({ returns }) =>
    returns.some((to) => {
      if (typeof to === "string") return uri === to;
      if ("via" in to) return uri === to.via;
      if ("startsWith" in to)
        return (
          uri.startsWith(to.startsWith) &&
          ONE_PART.test(uri.slice(to.startsWith.length))
        );
      return (
        local !== null &&
        local.path === to.path &&
        to.on.some((host) => host === local.host)
      );
    }),
  );
}

/** The address on the web that one of these is, or begins with. None for a program's own. */
const webAddress = (to: Return): string[] =>
  typeof to === "string"
    ? [to]
    : "via" in to
      ? [to.via]
      : "startsWith" in to
        ? [to.startsWith]
        : [];

const hostsOf = ({ documents = [], returns }: AiApp): string[] =>
  [...documents, ...returns.flatMap(webAddress)].map(
    (address) => new URL(address).hostname,
  );

const BY_HOST = new Map(
  AI_APPS.flatMap((app) => hostsOf(app).map((host) => [host, app] as const)),
);

/** Every host the apps on the list have, for the check of who may call /mcp from a page. */
export const APP_HOSTS: readonly string[] = [...BY_HOST.keys()];

/** Whether this is the document of an app on the list. Null when its host is on no list, so another rule may decide. */
export function listedDocument(url: URL): boolean | null {
  const documents = AI_APPS.flatMap((app) => app.documents ?? []);
  if (!documents.some((address) => new URL(address).host === url.host))
    return null;
  return documents.some((address) =>
    address.endsWith("/") ? url.href.startsWith(address) : url.href === address,
  );
}

/** The app whose host this is. */
export const appAt = (host: string): AiApp | undefined => BY_HOST.get(host);
