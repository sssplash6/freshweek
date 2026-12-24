import { take } from "@/lib/mcp/limits";
import { loggable } from "@/lib/mcp/log";
import {
  allowedRedirect,
  appAt,
  listedDocument,
  loopback,
} from "@/lib/mcp/oauth/apps";
import { claimedName } from "@/lib/mcp/oauth/claimed-name";
import {
  fetchClientDocument,
  type FetchDocument,
} from "@/lib/mcp/oauth/client-document";
import {
  looksRegistered,
  readRegistration,
  registrable,
  type Registration,
} from "@/lib/mcp/oauth/registration";
import {
  STAFF_BOT_HOST,
  STAFF_BOT_ID,
  STAFF_BOT_NAME,
  staffBotRedirect,
  telegramBot,
} from "@/lib/mcp/oauth/telegram";

export { allowedRedirect } from "@/lib/mcp/oauth/apps";

/**
 * Which AI apps may ask a person to connect, and where they may be sent back to.
 *
 * Two walls, and an app has to clear both. This server has to know its
 * `client_id`, in one of the four ways below, and the address it wants the code
 * sent to must be one that id may use AND one on our own list (apps.ts). What an
 * app says is only its word about itself; the list is ours.
 *
 *   a document   the id is its address, on a host we know (client-document.ts)
 *   registered   the id was given out here and is its own record (registration.ts)
 *   by hand      the one id in MCP_STATIC_CLIENT_ID
 *   the bot      the staff's own, in Telegram (telegram.ts)
 */

export type McpClient = {
  id: string;
  /** What the person is shown. The host is a fact; `name` is the app's own claim. */
  host: string;
  name: string | null;
  /** It registered itself, so nothing stands behind the name but where the person is sent back to. */
  registered?: true;
};

/* ------------------------------------------------------------------ *
 * Where a person may be sent back to
 * ------------------------------------------------------------------ */

/**
 * Whether the app itself named this address, in its document or when it
 * registered. Letter for letter, except that a loopback address matches on any
 * port (RFC 8252 §7.3): the program cannot know its port before it starts.
 * `localhost` and `127.0.0.1` stay two hosts.
 */
export function redirectListed(
  uri: string,
  listed: readonly string[],
): boolean {
  if (listed.includes(uri)) return true;
  const asked = loopback(uri);
  return (
    asked !== null &&
    listed.some((entry) => {
      const named = loopback(entry);
      return (
        named !== null && named.host === asked.host && named.path === asked.path
      );
    })
  );
}

/* ------------------------------------------------------------------ *
 * Who is asking
 * ------------------------------------------------------------------ */

/** Hosts added for one deployment, `MCP_CLIENT_HOSTS="tools.example.com, localhost:9443"`. */
function extraHosts(): Set<string> {
  return new Set(
    (process.env.MCP_CLIENT_HOSTS ?? "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** Whether this is the one id set up by hand, for an app that has no document. None is when it is blank. */
const isStaticId = (id: string): boolean =>
  id !== "" && id === (process.env.MCP_STATIC_CLIENT_ID ?? "").trim();

/**
 * Why this id may not send a person to this address, or null when it may, as far
 * as can be told without looking anything up. Asked before anybody signs in, so
 * it reads nothing: a stranger must not be able to make this server fetch.
 */
export function refusedClient(
  id: string,
  redirectUri: string,
  now: number = Date.now(),
): string | null {
  // First, so that no setting can give the bot's id to anything else.
  if (id === STAFF_BOT_ID) {
    if (!telegramBot()) return UNKNOWN_APP;
    return redirectUri === staffBotRedirect() ? null : WRONG_RETURN;
  }
  if (looksRegistered(id)) {
    const registration = readRegistration(id, now);
    if (registration === null) return UNKNOWN_APP;
    if (registration === "expired") return REGISTERED_LONG_AGO;
    // Held to the list again: an app may have been taken off it since.
    return redirectListed(redirectUri, registration.redirectUris) &&
      registrable(redirectUri)
      ? null
      : WRONG_RETURN;
  }
  if (!isStaticId(id) && documentUrl(id) === null) return UNKNOWN_APP;
  return allowedRedirect(redirectUri) ? null : WRONG_RETURN;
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
  const listed = listedDocument(url);
  if (listed !== null) return listed ? url : null;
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
  const refused = refusedClient(id, redirectUri, now);
  if (refused) return { refused };

  if (id === STAFF_BOT_ID)
    return { id, host: STAFF_BOT_HOST, name: `@${telegramBot()}` };
  // Nothing vouches for these two but the address they go back to, so that is
  // the host the person is shown.
  const host = new URL(redirectUri).hostname;
  if (looksRegistered(id)) {
    const registration = readRegistration(id, now) as Registration;
    return { id, host, name: registration.name, registered: true };
  }
  if (isStaticId(id)) return { id, host, name: null };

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
export const REGISTERED_LONG_AGO =
  "This app set itself up with FreshWeek too long ago to connect again. Remove FreshWeek from the app, add it once more, and connect.";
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
  return {
    id,
    host: new URL(id).host,
    name: claimedName(client_name),
    redirectUris: redirect_uris,
  };
}

/** What to call an app in a sentence: the product where the host says which, else the host. */
export function appName(host: string): string {
  if (host === STAFF_BOT_HOST) return STAFF_BOT_NAME;
  if (["localhost", "127.0.0.1", "[::1]"].includes(host))
    return "An app on your computer";
  return appAt(host)?.name ?? host;
}

/**
 * Whether two ids are the same app's, as far as anybody can tell. An app that
 * registers gets a new id every time it does, so those go by what they call
 * themselves; the caller compares the hosts. Two that give no name have nothing
 * in common that anybody could see, so they are two.
 */
export const sameApp = (
  one: { id: string; name: string | null },
  other: { id: string; name: string | null },
): boolean =>
  one.id === other.id ||
  (looksRegistered(one.id) &&
    looksRegistered(other.id) &&
    one.name !== null &&
    one.name === other.name);
