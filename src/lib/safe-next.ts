// Where to send somebody after they sign in, when the address came from a URL
// anybody can write (/signin?next=…). No server-only imports: the proxy and the
// onboarding form read this too.
//
// Only a path on this site: "/connect/upload/x". Never another site:
// "//evil.example" and "/\evil.example" are both read by browsers as another
// host, and an open redirect behind a Google sign-in is a phishing kit. Never
// the sign-in page itself, which would send a fresh sign-in round in a circle.

const MAX_LENGTH = 4000;

export function safeNext(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_LENGTH) {
    return undefined;
  }
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\")) {
    return undefined;
  }
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return undefined;
  // Parsed against a placeholder host: anything that resolves elsewhere is out.
  const url = new URL(raw, "https://freshweek.invalid");
  if (url.host !== "freshweek.invalid") return undefined;
  // Asked again of what is given back: tidying the dots out of a path can leave
  // two slashes at the front of it.
  if (url.pathname.startsWith("//")) return undefined;
  if (url.pathname === "/signin" || url.pathname.startsWith("/api/auth")) {
    return undefined;
  }
  return `${url.pathname}${url.search}`;
}

/** Everybody's first page, and where a sign-in with nowhere to go ends up. */
const HOME = "/dashboard";

/** `next` when it is one of our own paths, else the dashboard. */
export function nextOrHome(next: unknown): string {
  return safeNext(next) ?? HOME;
}

/**
 * `gate` (/signin, /pending, /onboarding) carrying the page somebody was on
 * their way to, so the last gate they pass sends them there.
 */
export function gateTo(gate: string, next: unknown): string {
  const path = safeNext(next);
  return path && path !== "/" && path !== HOME
    ? `${gate}?next=${encodeURIComponent(path)}`
    : gate;
}

/** The sign-in address that comes back to `path` afterwards. */
export function loginFor(path: string): string {
  return gateTo("/signin", path);
}

/** See `signInAgainFor`. */
const NOBODY_THERE = "nobody";

/**
 * The same, from a page that looked and found no such account. The browser may
 * still hold a session, which outlives the account it was made for. The proxy
 * cannot tell, and would send that person straight back to `path`, and `path`
 * here, for ever. This says to show them the sign-in page all the same.
 */
export function signInAgainFor(path: string): string {
  const url = loginFor(path);
  return `${url}${url.includes("?") ? "&" : "?"}${NOBODY_THERE}=1`;
}

/** Whether the sign-in page was opened by `signInAgainFor`. Anybody can write it: it only shows them that page. */
export const mustSignInAgain = (params: URLSearchParams): boolean =>
  params.has(NOBODY_THERE);
