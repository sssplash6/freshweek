import { take } from "@/lib/mcp/limits";
import { loggable } from "@/lib/mcp/log";
import {
  fetchClientDocument,
  type FetchDocument,
} from "@/lib/mcp/oauth/client-document";

/**
 * Which AI apps may ask a person to connect, and where they may be sent back to.
 *
 * Two walls, and an app has to clear both. Its `client_id` must be the address
 * of a document on a host we know (or the one id set up by hand), and the
 * address it wants the code sent to must be in that document AND on our own
 * list below. A document is only the app's word about itself; the list is ours.
 *
 * There is no open registration: that would let anybody put a name of their
 * choosing on our consent page.
 */

export type McpClient = {
  id: string;
  /** What the person is shown. The host is a fact; `name` is the app's own claim. */
  host: string;
  name: string | null;
};

/* ------------------------------------------------------------------ *
 * Where a person may be sent back to
 * ------------------------------------------------------------------ */

const CALLBACKS = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
]);

/** ChatGPT's older form, one per connection. One path segment, and no query to smuggle anything in. */
const CHATGPT_CONNECTION =
  /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]+$/;

/** A program on the person's own computer, which picks a free port each time. */
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1)(?::(\d{1,5}))?\/callback$/;

export function allowedRedirect(uri: string): boolean {
  if (CALLBACKS.has(uri) || CHATGPT_CONNECTION.test(uri)) return true;
  const loopback = LOOPBACK.exec(uri);
  return (
    loopback !== null &&
    (loopback[2] === undefined || Number(loopback[2]) <= 65535)
  );
}

export const isLoopback = (uri: string): boolean => LOOPBACK.test(uri);

/**
 * Whether the app's document lists this address. Letter for letter, except that
 * a loopback address matches on any port (RFC 8252 §7.3): the program cannot
 * know its port before it starts. `localhost` and `127.0.0.1` stay two hosts.
 */
export function redirectListed(
  uri: string,
  listed: readonly string[],
): boolean {
  if (listed.includes(uri)) return true;
  const asked = LOOPBACK.exec(uri);
  return (
    asked !== null &&
    listed.some((entry) => LOOPBACK.exec(entry)?.[1] === asked[1])
  );
}

/* ------------------------------------------------------------------ *
 * Who is asking
 * ------------------------------------------------------------------ */

const KNOWN_HOSTS = new Set(["claude.ai", "claude.com", "chatgpt.com"]);

/** Hosts added for one deployment, `MCP_CLIENT_HOSTS="tools.example.com, localhost:9443"`. */
function extraHosts(): Set<string> {
  return new Set(
    (process.env.MCP_CLIENT_HOSTS ?? "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** The one id set up by hand, for an app that has no document. Off when blank. */
const staticClientId = (): string =>
  (process.env.MCP_STATIC_CLIENT_ID ?? "").trim();

/**
 * Whether an id is one we would look up at all. Asked before anybody signs in,
 * so it reads nothing: a stranger must not be able to make this server fetch.
 */
export function knownClientId(id: string): boolean {
  return (
    (staticClientId() !== "" && id === staticClientId()) ||
    documentUrl(id) !== null
  );
}

function documentUrl(id: string): URL | null {
  let url: URL;
  try {
    url = new URL(id);
  } catch {
    return null;
  }
  // Written any other way it is a second name for the same app ("/oauth/../x",
  // a capital, a stray port), and an id is compared as text everywhere else.
  if (url.href !== id || url.protocol !== "https:") return null;
  if (url.username || url.password || url.hash || url.search) return null;
  if (KNOWN_HOSTS.has(url.host))
    return url.pathname.startsWith("/oauth/") ? url : null;
  return extraHosts().has(url.host) && url.pathname !== "/" ? url : null;
}

type Described = McpClient & { redirectUris: string[] };

const MAX_CACHE_SECONDS = 60 * 60;
/** How long a document that could not be read is not asked for again, by anybody. */
const FAILED_SECONDS = 60;
const MAX_CACHED = 200;

/**
 * Documents already read, for an hour at most. In memory, which is enough: each
 * instance reads one for itself, and a restart only reads them again.
 */
const documents = new Map<
  string,
  { client: Described | null; until: number }
>();
/** The ones being read now, so ten people opening the page together ask once. */
const reading = new Map<string, Promise<Described>>();

/** For tests: forget every document read so far. */
export const forgetClients = (): void => {
  documents.clear();
  reading.clear();
};

/**
 * The app behind `id`, if it may be sent to `redirectUri`. Otherwise why not, in
 * words for the person looking at the page: nothing is sent to an address that
 * has not passed, not even an error.
 *
 * `askedBy` is whoever has the page open. Reading a document is a request this
 * server sends where they say, so one person gets only a few new ones a minute.
 */
export async function clientFrom(
  id: string,
  redirectUri: string,
  askedBy: string,
  fetchDocument: FetchDocument = fetchClientDocument,
  now: number = Date.now(),
): Promise<McpClient | { refused: string }> {
  if (!knownClientId(id)) return { refused: UNKNOWN_APP };
  if (!allowedRedirect(redirectUri)) return { refused: WRONG_RETURN };

  if (id === staticClientId()) {
    // Nothing vouches for this one but the address it goes back to, so that is
    // the host the person is shown.
    return { id, host: new URL(redirectUri).hostname, name: null };
  }

  let client: Described;
  try {
    client = await describedBy(id, askedBy, fetchDocument, now);
  } catch (error) {
    console.warn(
      `[mcp] client document refused: ${id} ${loggable(error instanceof Error ? error.message : String(error))}`,
    );
    return {
      refused:
        "This app's details couldn't be read. Try connecting again in a minute.",
    };
  }
  if (!redirectListed(redirectUri, client.redirectUris))
    return { refused: WRONG_RETURN };
  return { id: client.id, host: client.host, name: client.name };
}

export const UNKNOWN_APP =
  "FreshWeek doesn't know the app that sent you here, so nothing was connected.";
export const WRONG_RETURN =
  "The app asked to be sent somewhere FreshWeek doesn't send people, so nothing was connected.";

async function describedBy(
  id: string,
  askedBy: string,
  fetchDocument: FetchDocument,
  now: number,
): Promise<Described> {
  const kept = documents.get(id);
  if (kept && kept.until > now) {
    if (!kept.client) throw new Error("could not be read a moment ago");
    return kept.client;
  }
  const already = reading.get(id);
  if (already) return already;
  // Not kept as a failure: it is this person's limit, and the app is everybody's.
  if (!take("documents", askedBy, now))
    throw new Error("is one app too many for this person this minute");
  const read = readAndKeep(id, fetchDocument, now).finally(() =>
    reading.delete(id),
  );
  reading.set(id, read);
  return read;
}

async function readAndKeep(
  id: string,
  fetchDocument: FetchDocument,
  now: number,
): Promise<Described> {
  const keep = (client: Described | null, seconds: number) => {
    // The oldest goes, not all of them: made-up addresses must not push out the real apps at once.
    documents.delete(id);
    if (documents.size >= MAX_CACHED)
      documents.delete(documents.keys().next().value!);
    documents.set(id, { client, until: now + seconds * 1000 });
  };
  try {
    const { body, maxAgeSeconds } = await fetchDocument(id);
    const client = readDocument(id, body);
    keep(
      client,
      Math.min(maxAgeSeconds ?? MAX_CACHE_SECONDS, MAX_CACHE_SECONDS),
    );
    return client;
  } catch (error) {
    keep(null, FAILED_SECONDS);
    throw error;
  }
}

/** The fields we use out of a document, or a throw that says what is wrong with it. */
function readDocument(id: string, body: unknown): Described {
  if (typeof body !== "object" || body === null)
    throw new Error("is not a JSON object");
  const { client_id, client_name, redirect_uris } = body as Record<
    string,
    unknown
  >;
  // The document must claim the address it was read from, or any file on the
  // host that happens to be JSON could stand in for the app.
  if (client_id !== id) throw new Error("names another client_id");
  if (
    !Array.isArray(redirect_uris) ||
    !redirect_uris.every((uri) => typeof uri === "string")
  ) {
    throw new Error("has no redirect_uris");
  }
  const name =
    typeof client_name === "string"
      ? client_name
          .replace(/[\s\p{Cc}]+/gu, " ")
          .trim()
          .slice(0, 80)
      : "";
  return {
    id,
    host: new URL(id).host,
    name: name || null,
    redirectUris: redirect_uris,
  };
}

/** What to call an app in a sentence: the product where the host says which, else the host. */
export function appName(host: string): string {
  if (host === "claude.ai" || host === "claude.com") return "Claude";
  if (host === "chatgpt.com") return "ChatGPT";
  if (host === "localhost" || host === "127.0.0.1")
    return "An app on your computer";
  return host;
}
