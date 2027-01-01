/**
 * How often one person's AI apps may call, and how often a token may be guessed.
 *
 * Counted in memory, by each instance for itself. With several running, somebody
 * can get as many times these numbers as there are instances, and a restart
 * forgets the last minute. That is enough for what these are for, which is to
 * stop a model caught in a loop. Nothing that must be exact is counted here: a
 * change sent twice is caught in the database (repeat.ts), and no code or token
 * is short enough to guess at any speed.
 */

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

/**
 * Per person and minute, across every app they connected. A person asking
 * questions never comes near these; a model stuck in a loop does. Writes are
 * tighter because each may notify somebody. Destructive ones get as many as
 * writes, counted apart: most changes here are of that kind, and at ten a Monday
 * meeting's attendance, one lead to a call, stopped partway.
 */
export const CALLS_PER_MINUTE = {
  read: 120,
  write: 30,
  destructive: 30,
} as const;

/**
 * Per person, whatever the kind. Each call leaves a row in the database
 * everything else is in, and an app that ran at the minute's limit all day would leave
 * two hundred thousand.
 */
export const CALLS_PER_DAY = 5_000;

/**
 * Per person, for whole requests and not only tool calls: asking for the list
 * costs more than most tools do. Above what the calls add up to, so that an app
 * in a loop is told so in words first (run.ts) and shut out only if it goes on.
 */
export const REQUESTS_PER_MINUTE = 300;

/** Malformed token requests per address (`failed` in oauth/form.ts). High, because everybody's Claude shares a few addresses. */
export const TOKEN_FAILURES_PER_MINUTE = 60;

/** Per connection. An app renews once an hour; one on two screens, a few times more. */
export const REFRESHES_PER_MINUTE = 30;

const LIMITS = {
  read: [CALLS_PER_MINUTE.read, MINUTE],
  write: [CALLS_PER_MINUTE.write, MINUTE],
  destructive: [CALLS_PER_MINUTE.destructive, MINUTE],
  day: [CALLS_PER_DAY, DAY],
  requests: [REQUESTS_PER_MINUTE, MINUTE],
  failures: [TOKEN_FAILURES_PER_MINUTE, MINUTE],
  refreshes: [REFRESHES_PER_MINUTE, MINUTE],
  /** New client documents looked up for one person: they are connecting one app, perhaps two. */
  documents: [10, MINUTE],
  /** Rows that say "over the limit": the first says it, and a loop would write thousands. */
  limitedRows: [1, MINUTE],
} as const satisfies Record<string, readonly [most: number, windowMs: number]>;

export type Limit = keyof typeof LIMITS;

/**
 * How many people or addresses one limit remembers. The one heard from longest
 * ago is forgotten first, so a caller who invents addresses costs no more memory
 * and no more time than one who does not.
 */
export const MAX_KEYS = 5_000;

// On globalThis, because Next may load this module once per route and the two
// MCP routes must count together. A book for each limit, so filling one cannot
// push anybody out of another.
const store = globalThis as unknown as {
  mcpHits?: Map<Limit, Map<string, number[]>>;
};
const books: Map<Limit, Map<string, number[]>> = (store.mcpHits ??= new Map());

/** Counts one against `who` and says true, or says false when they have had all they get. A refused one is not counted. */
export function take(
  limit: Limit,
  who: string,
  now: number = Date.now(),
): boolean {
  const [most, windowMs] = LIMITS[limit];
  let book = books.get(limit);
  if (!book) books.set(limit, (book = new Map()));
  const recent = (book.get(who) ?? []).filter((at) => now - at < windowMs);
  if (recent.length >= most) return false;
  recent.push(now);
  // Out and in again, which keeps the map in the order they were last heard from.
  book.delete(who);
  book.set(who, recent);
  if (book.size > MAX_KEYS) book.delete(book.keys().next().value!);
  return true;
}

/** For tests. */
export const forgetHits = (): void => books.clear();
/** For tests: how many a limit remembers now. */
export const remembered = (limit: Limit): number => books.get(limit)?.size ?? 0;
