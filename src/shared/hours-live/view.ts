// THE LIVE HOURS-PAY CARD, shared by FreshWeek and Freshlog.
//
// This folder (src/shared/hours-live: view.ts, view.test.ts, card.tsx,
// card.css) is COPIED BYTE FOR BYTE between the two repos, the way
// lib/freshlog/contract.ts (FreshWeek) and lib/payroll-api/contract.ts
// (Freshlog) are. Change it in one and copy it to the other in the same
// breath, or the two cards stop showing the same thing.
//
//   github.com/sssplash6/Weak-Lee   FreshWeek: computes the figures
//   github.com/sssplash6/freshlog   Freshlog:  shows them on /mentor
//
// FreshWeek is the one that knows the figures: what a session is worth comes
// from Freshlog's hours and rates, but whether it is paid, filed or still to
// file lives in FreshWeek's payroll. So FreshWeek builds a `LiveHours` (its
// lib/hoursLive.ts) for its own dashboard, and serves the same to Freshlog's
// server at GET /api/hours/v1/live?email=, behind the shared payroll secret.
// Freshlog reads it with `parseLiveHours` below and renders the same card.
//
// This file is the pure half: the shape, the arithmetic and the wording. No
// database, no env, no imports — the browser loads it too.
//
// The card is a read-out, never a bill. What a mentor is actually paid is
// worked out when they file in FreshWeek; the card shows the same sessions as
// they accrue, priced the same way: minutes × the rate in force on the
// session's day, summed exactly in minute-cents (minutes × cents per hour) and
// divided by 60 only to display.
//
// MISSED SESSIONS ARE APART (2 December 2026). A session the student did not
// attend is not paid for now — mentors are paid differently for missed hours
// and that rate is not set yet. It has the status "missed", no rate, and is
// in no figure of hours or money here: not a day's, not the month's, not the
// chart's. Its minutes are counted on their own (`missedMinutes`) and the
// card says them on their own.

/** One rate row: from this day on, this many cents an hour. */
export type LiveRate = { effectiveFrom: string; centsPerHour: number };

/**
 * Where a session stands in FreshWeek's books:
 *   paid   on a request finance has paid
 *   filed  on a live request that isn't paid yet
 *   open   not on any request yet — it goes on the next one
 *   typed  in a month this person filed by hand, so it is never billed
 *          by the hour (lib/hoursBilling.ts billFor) and isn't counted here
 *   missed the student did not attend: not paid for now, counted apart
 */
export type LiveSessionStatus = "paid" | "filed" | "open" | "typed" | "missed";

export type LiveSession = {
  id: string;
  date: string; // YYYY-MM-DD
  minutes: number;
  /** 0 for a missed session, which has no rate. */
  centsPerHour: number;
  student: string;
  program: string;
  noShow: boolean;
  extra: boolean;
  disputed: boolean;
  status: LiveSessionStatus;
};

export type LiveHoursData = {
  /** When the server read Freshlog (ISO). */
  generatedAt: string;
  /** Today in Tashkent, YYYY-MM-DD. */
  today: string;
  /** The first day this mentor's hours count: their first rate, never before 1 Dec 2026. */
  startsOn: string;
  rates: LiveRate[];
  /** Sessions on or after `startsOn`, ascending by date; missed ones included. */
  sessions: LiveSession[];
  /**
   * What a pay request filed right now would put in base salary (whole USD),
   * and the net minutes it would bill. Null when that can't be worked out.
   */
  next: { salary: number; minutes: number } | null;
};

export type LiveHours =
  | { state: "none" } // not paid by the hour: no widget
  | { state: "unavailable"; message: string } // Freshlog didn't answer
  | { state: "blocked"; message: string } // paid by the hour, but can't be shown
  | { state: "ok"; data: LiveHoursData };

/** One request line, as far as a session's status needs it. */
export type StatusLine = { sessionId: string; minutes: number; paid: boolean };

/**
 * Each session's status from the lines on this person's live requests
 * (any status but EXPIRED) and the months they filed by hand.
 */
export function sessionStatus(
  session: { id: string; date: string; minutes: number },
  lines: readonly StatusLine[],
  typedMonths: ReadonlySet<string>,
): LiveSessionStatus {
  let held = 0;
  let paid = 0;
  for (const l of lines) {
    if (l.sessionId !== session.id) continue;
    held += l.minutes;
    if (l.paid) paid += l.minutes;
  }
  if (held <= 0 && typedMonths.has(session.date.slice(0, 7))) return "typed";
  if (held >= session.minutes) return paid >= session.minutes ? "paid" : "filed";
  return "open";
}

/** "YYYY-MM" keys from `from`'s month to `to`'s, inclusive; empty if to < from. */
export function monthKeys(from: string, to: string): string[] {
  const keys: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const endY = Number(to.slice(0, 4));
  const endM = Number(to.slice(5, 7));
  while (y < endY || (y === endY && m <= endM)) {
    keys.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return keys;
}

/** The rate in force on `day` (latest start on or before it), or null. */
export function rateOnDay(rates: readonly LiveRate[], day: string): number | null {
  let best: LiveRate | null = null;
  for (const r of rates) {
    // Rates arrive oldest first; a later row on the same day is a correction.
    if (r.effectiveFrom <= day && (!best || r.effectiveFrom >= best.effectiveFrom)) best = r;
  }
  return best ? best.centsPerHour : null;
}

export type LiveDay = {
  date: string; // YYYY-MM-DD
  day: number; // 1–31
  /** Counted minutes (typed-month and missed sessions excluded). */
  minutes: number;
  /** Σ minutes × centsPerHour of the counted sessions. */
  minuteCents: number;
  /** Minutes of the day's missed sessions: unpaid, and not in `minutes`. */
  missedMinutes: number;
  /** Every session of the day, missed and typed ones included. */
  sessions: LiveSession[];
  future: boolean;
  today: boolean;
  /** Before this mentor's hours start counting. */
  beforeStart: boolean;
};

export type LiveMonth = {
  key: string; // YYYY-MM
  days: LiveDay[];
  minutes: number;
  minuteCents: number;
  /** minute-cents by where they stand. */
  byStatus: Record<Exclude<LiveSessionStatus, "typed" | "missed">, number>;
  /** Counted sessions; a missed one is in `missedCount` instead. */
  sessionCount: number;
  /** The month's missed sessions and their minutes: in no figure above. */
  missedCount: number;
  missedMinutes: number;
  /** Distinct rates the month's counted sessions were priced at, ascending. */
  rates: number[];
};

/** A month of the widget: every day, with its sessions and totals. */
export function monthView(data: LiveHoursData, key: string): LiveMonth {
  const year = Number(key.slice(0, 4));
  const month = Number(key.slice(5, 7));
  const length = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const byDate = new Map<string, LiveSession[]>();
  for (const s of data.sessions) {
    if (!s.date.startsWith(key)) continue;
    byDate.set(s.date, [...(byDate.get(s.date) ?? []), s]);
  }
  const byStatus = { paid: 0, filed: 0, open: 0 };
  const rates = new Set<number>();
  let sessionCount = 0;
  let missedCount = 0;
  const days: LiveDay[] = [];
  for (let d = 1; d <= length; d++) {
    const date = `${key}-${String(d).padStart(2, "0")}`;
    const sessions = byDate.get(date) ?? [];
    let minutes = 0;
    let minuteCents = 0;
    let missedMinutes = 0;
    for (const s of sessions) {
      if (s.status === "typed") continue;
      if (s.status === "missed") {
        missedMinutes += s.minutes;
        missedCount += 1;
        continue;
      }
      minutes += s.minutes;
      minuteCents += s.minutes * s.centsPerHour;
      byStatus[s.status] += s.minutes * s.centsPerHour;
      rates.add(s.centsPerHour);
      sessionCount += 1;
    }
    days.push({
      date,
      day: d,
      minutes,
      minuteCents,
      missedMinutes,
      sessions,
      future: date > data.today,
      today: date === data.today,
      beforeStart: date < data.startsOn,
    });
  }
  return {
    key,
    days,
    minutes: days.reduce((s, d) => s + d.minutes, 0),
    minuteCents: days.reduce((s, d) => s + d.minuteCents, 0),
    byStatus,
    sessionCount,
    missedCount,
    missedMinutes: days.reduce((s, d) => s + d.missedMinutes, 0),
    rates: [...rates].sort((a, b) => a - b),
  };
}

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** "December" — with the year when it isn't `todayYear`. */
export function monthName(key: string, todayYear?: number): string {
  const y = Number(key.slice(0, 4));
  const name = MONTH_NAMES[Number(key.slice(5, 7)) - 1];
  return todayYear === undefined || y === todayYear ? name : `${name} ${y}`;
}

/** "Thu, Dec 4" */
export function dayName(ymd: string): string {
  return new Date(`${ymd}T00:00:00.000Z`).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** "1 December" */
export function longDay(ymd: string): string {
  return `${Number(ymd.slice(8, 10))} ${MONTH_NAMES[Number(ymd.slice(5, 7)) - 1]}`;
}

/** The month's running total (counted minute-cents) at the end of each day. */
export function runningTotals(view: LiveMonth): number[] {
  let sum = 0;
  return view.days.map((d) => (sum += d.minuteCents));
}

/**
 * The last day the month's line reaches: today in the current month (or a
 * later day something was already logged on), the month's end otherwise.
 * -1 when the month hasn't started.
 */
export function lineEnd(view: LiveMonth): number {
  const today = view.days.findIndex((d) => d.today);
  if (today < 0) return view.days[0].future ? -1 : view.days.length - 1;
  let end = today;
  view.days.forEach((d, i) => {
    if (d.minuteCents > 0 && i > end) end = i;
  });
  return end;
}


// ----- Money and time, as the card writes them -----

/** Exact cents, shown to the cent: "$12.50", "−$3.33", "$1,240.00". */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? "−" : "";
  const rounded = Math.round(Math.abs(cents));
  return `${sign}$${Math.floor(rounded / 100).toLocaleString("en-US")}.${String(rounded % 100).padStart(2, "0")}`;
}

/** Whole dollars: "$363", "−$20". */
export function formatDollars(dollars: number): string {
  return `${dollars < 0 ? "−" : ""}$${Math.abs(dollars).toLocaleString("en-US")}`;
}

/** "2 h 05 min", "45 min", "13 h". */
export function formatMinutes(minutes: number): string {
  const sign = minutes < 0 ? "−" : "";
  const abs = Math.abs(minutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  if (h === 0) return `${sign}${m} min`;
  return `${sign}${h} h${m ? ` ${String(m).padStart(2, "0")} min` : ""}`;
}

/** "$25/h", "$22.50/h". */
export function formatRate(centsPerHour: number): string {
  return centsPerHour % 100 === 0
    ? `$${centsPerHour / 100}/h`
    : `$${(centsPerHour / 100).toFixed(2)}/h`;
}

// ----- Reading one off the wire -----

/** The answer couldn't be trusted; the card treats it as "couldn't reach". */
export class LiveHoursUnreadable extends Error {}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const STATUSES: readonly LiveSessionStatus[] = ["paid", "filed", "open", "typed", "missed"];

function fail(what: string): never {
  throw new LiveHoursUnreadable(`Unreadable live hours (${what}).`);
}
function rec(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(what);
  return v as Record<string, unknown>;
}
function text(v: unknown, what: string): string {
  if (typeof v !== "string") fail(what);
  return v;
}
function day(v: unknown, what: string): string {
  const s = text(v, what);
  if (!DAY.test(s)) fail(what);
  return s;
}
function whole(v: unknown, what: string, min: number): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) fail(what);
  return v;
}
function flag(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") fail(what);
  return v;
}

/**
 * A `LiveHours` from untrusted JSON, every field checked: Freshlog renders
 * what FreshWeek sends, and a malformed answer must show "couldn't reach",
 * never a wrong figure or a crashed page. Throws LiveHoursUnreadable.
 */
export function parseLiveHours(raw: unknown): LiveHours {
  const r = rec(raw, "answer");
  if (r.state === "none") return { state: "none" };
  if (r.state === "unavailable" || r.state === "blocked") {
    return { state: r.state, message: text(r.message, "message").slice(0, 500) };
  }
  if (r.state !== "ok") fail("state");
  const d = rec(r.data, "data");
  const generatedAt = text(d.generatedAt, "generatedAt");
  if (Number.isNaN(Date.parse(generatedAt))) fail("generatedAt");
  if (!Array.isArray(d.rates) || !Array.isArray(d.sessions)) fail("lists");
  const next = d.next === null ? null : rec(d.next, "next");
  return {
    state: "ok",
    data: {
      generatedAt,
      today: day(d.today, "today"),
      startsOn: day(d.startsOn, "startsOn"),
      rates: d.rates.map((v) => {
        const x = rec(v, "rate");
        return {
          effectiveFrom: day(x.effectiveFrom, "rate day"),
          centsPerHour: whole(x.centsPerHour, "rate", 0),
        };
      }),
      sessions: d.sessions.map((v) => {
        const s = rec(v, "session");
        const status = text(s.status, "status") as LiveSessionStatus;
        if (!STATUSES.includes(status)) fail("status");
        return {
          id: text(s.id, "session id"),
          date: day(s.date, "session day"),
          minutes: whole(s.minutes, "minutes", 1),
          centsPerHour: whole(s.centsPerHour, "session rate", 0),
          student: text(s.student, "student").slice(0, 200),
          program: text(s.program, "program").slice(0, 200),
          noShow: flag(s.noShow, "no-show"),
          extra: flag(s.extra, "extra"),
          disputed: flag(s.disputed, "disputed"),
          status,
        };
      }),
      next:
        next === null
          ? null
          : {
              salary: whole(next.salary, "salary", Number.MIN_SAFE_INTEGER),
              minutes: whole(next.minutes, "next minutes", Number.MIN_SAFE_INTEGER),
            },
    },
  };
}
