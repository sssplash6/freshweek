// The live hours-pay widget on the dashboard (app/dashboard/_components/
// HoursWidget.tsx): what it is sent, and the pure arithmetic it runs on it.
// No database, no env — the server half is lib/hoursLive.ts, and this file is
// imported by the browser too.
//
// The widget is a read-out, never a bill. What a mentor is actually paid is
// worked out when they file (lib/hoursBilling.ts); the widget shows the same
// sessions as they accrue, priced the same way (minutes × the rate in force on
// the session's day, summed exactly, in minute-cents — see lib/hoursPay.ts).

import type { PayRate } from "@/lib/freshlog/contract";

/**
 * Where a session stands in FreshWeek's books:
 *   paid   on a request finance has paid
 *   filed  on a live request that isn't paid yet
 *   open   not on any request yet — it goes on the next one
 *   typed  in a month this person filed by hand, so it is never billed
 *          by the hour (lib/hoursBilling.ts billFor) and isn't counted here
 */
export type LiveSessionStatus = "paid" | "filed" | "open" | "typed";

export type LiveSession = {
  id: string;
  date: string; // YYYY-MM-DD
  minutes: number;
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
  /** The first day this mentor's hours count (lib/hoursPay.ts hoursStartFor). */
  startsOn: string;
  rates: PayRate[];
  /** Sessions held on or after `startsOn`, ascending by date. */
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

/** The cookie that remembers a viewer hid the widget. */
export const HOURS_WIDGET_COOKIE = "fw_hours_widget";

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
export function rateOnDay(rates: readonly PayRate[], day: string): number | null {
  let best: PayRate | null = null;
  for (const r of rates) {
    // Rates arrive oldest first; a later row on the same day is a correction.
    if (r.effectiveFrom <= day && (!best || r.effectiveFrom >= best.effectiveFrom)) best = r;
  }
  return best ? best.centsPerHour : null;
}

export type LiveDay = {
  date: string; // YYYY-MM-DD
  day: number; // 1–31
  /** Counted minutes (typed-month sessions excluded). */
  minutes: number;
  /** Σ minutes × centsPerHour of the counted sessions. */
  minuteCents: number;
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
  byStatus: Record<Exclude<LiveSessionStatus, "typed">, number>;
  sessionCount: number;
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
  const days: LiveDay[] = [];
  for (let d = 1; d <= length; d++) {
    const date = `${key}-${String(d).padStart(2, "0")}`;
    const sessions = byDate.get(date) ?? [];
    let minutes = 0;
    let minuteCents = 0;
    for (const s of sessions) {
      if (s.status === "typed") continue;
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
