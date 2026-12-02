// Mentor pay from Freshlog hours: the pure arithmetic. No database, no network
// — every rule about money lives here so it can be tested exhaustively
// (hoursPay.test.ts), and the server code around it only fetches and stores.
//
// THE RULE. A pay request bills every payable minute that no live request has
// billed yet:
//
//     for each session:  minutes payable now  −  minutes already billed
//
// "Already billed" is every PayrollHoursLine on a request that has not EXPIRED,
// other than the one being filed (lib/hoursBilling.ts reads them). So:
//
//   • a new session, or one logged late for an earlier month → a line for it;
//   • minutes raised after it was billed → a line for the extra minutes;
//   • minutes lowered, or the session voided or deleted → a NEGATIVE line;
//   • a request declined then expired → its minutes are unbilled again, and
//     come back on the next request;
//   • a payment undone → the request still holds its lines, nothing re-bills.
//
// A session the student MISSED is not paid for now (2 December 2026): mentors
// are paid differently for missed hours and that rate is not set yet. Freshlog
// keeps it out of the payable sessions and sends it in a list of its own
// (lib/freshlog/contract.ts MissedSession), so here it is simply not payable:
// it bills nothing, and one billed as attended and marked missed afterwards is
// reversed exactly like a removed one. Nothing in this file adds missed
// minutes to a bill, a salary or a total of hours.
//
// Minutes are tracked exactly, per session, so nothing drifts across months.
// Money is summed exactly too: a line's value is minutes × centsPerHour / 60
// cents, which is often fractional (7 min at $25/h = 291⅔¢), so totals are kept
// in "minute-cents" (minutes × cents per hour) and divided ONCE, then rounded
// half-up to whole dollars ONCE — FreshWeek's salary is whole dollars, and
// rounding per line would quietly re-price every line. One request can gain or
// lose at most 50¢ to that rounding.
//
// A rate is fixed per session by Freshlog (the rate in force on the day it was
// held). If that rate differs from what a session was billed at — a rate typo
// corrected after billing — the billed lines are reversed at their own rates
// and the session re-billed at the new one (two REPRICE lines), so the books
// always end at exactly payable minutes × current rate.

import type { PayableSession } from "@/lib/freshlog/contract";

/**
 * The first day FreshWeek pays anyone by the hour: 1 December 2026, as the
 * founders set it on 30 November. Every session held before it was covered by
 * a typed salary, so it is never billed, whatever start date a rate carries in
 * Freshlog. (Freshlog lets a rate start as early as the first of the current
 * month, and its form offers today, so a rate typed on 30 November could
 * otherwise reach back into November.)
 */
export const HOURS_PAY_FROM = "2026-12-01";

/**
 * The day a mentor's hours start counting: the start of their first rate, but
 * never before HOURS_PAY_FROM. Null when they have no rate.
 */
export function hoursStartFor(rates: readonly { effectiveFrom: string }[]): string | null {
  if (rates.length === 0) return null;
  const first = rates.reduce(
    (min, r) => (r.effectiveFrom < min ? r.effectiveFrom : min),
    rates[0].effectiveFrom,
  );
  return first > HOURS_PAY_FROM ? first : HOURS_PAY_FROM;
}

export type HoursLineKind = "NEW" | "MORE" | "LESS" | "REMOVED" | "REPRICE";

/** A line already on a live request. Ordered oldest first by the caller. */
export type BilledLine = {
  sessionId: string;
  minutes: number; // signed
  centsPerHour: number;
  // The copy taken when it was billed — what a reversal is labelled with once
  // the session itself is gone from Freshlog.
  sessionDate: string; // YYYY-MM-DD
  loggedAt: string; // ISO
  student: string;
  program: string;
  noShow: boolean;
  extra: boolean;
  disputed: boolean;
};

/** A line to freeze onto the request being filed. */
export type HoursLine = BilledLine & { kind: HoursLineKind };

export type HoursBill = {
  lines: HoursLine[];
  /** Σ minutes × centsPerHour — exact; cents are this / 60. */
  minuteCents: number;
  /** minuteCents as whole dollars, rounded half-up once. May be negative. */
  salary: number;
  /** Net minutes billed by this request (may be negative). */
  minutes: number;
};

/** Exact value of a line, in cents (may be fractional). */
export function lineCents(line: { minutes: number; centsPerHour: number }): number {
  return (line.minutes * line.centsPerHour) / 60;
}

/**
 * Whole dollars from minute-cents, rounded half-up (away from zero for a
 * negative total, so +x and −x round to opposites). Integer arithmetic: a
 * dollar is 6000 minute-cents.
 */
export function dollarsFromMinuteCents(minuteCents: number): number {
  if (!Number.isSafeInteger(minuteCents)) {
    throw new Error("Hours total is out of range.");
  }
  const sign = minuteCents < 0 ? -1 : 1;
  const abs = Math.abs(minuteCents);
  const whole = Math.floor(abs / 6000);
  const rest = abs - whole * 6000;
  return sign * (rest >= 3000 ? whole + 1 : whole);
}

/** The cents the final rounding added (+) or shaved (−), for display. */
export function roundingCents(bill: { minuteCents: number; salary: number }): number {
  return bill.salary * 100 - bill.minuteCents / 60;
}

function labelsOf(s: PayableSession): Omit<BilledLine, "minutes" | "centsPerHour"> {
  return {
    sessionId: s.id,
    sessionDate: s.date,
    loggedAt: s.loggedAt,
    student: s.student,
    program: s.program,
    noShow: s.noShow,
    extra: s.extra,
    disputed: s.disputed,
  };
}

/**
 * What the request being filed bills, given what Freshlog says is payable now
 * and what live requests have already billed.
 *
 * `billed` must hold EVERY live line for every session in `payable`, plus
 * every live line of this mentor's (so a session gone from Freshlog is seen and
 * reversed). Extra lines for other sessions are harmless: a session absent from
 * `payable` is read as 0 payable minutes, which is exactly what absent means.
 */
export function billHours(payable: PayableSession[], billed: BilledLine[]): HoursBill {
  const now = new Map<string, PayableSession>();
  for (const s of payable) {
    if (now.has(s.id)) throw new Error(`Freshlog listed session ${s.id} twice.`);
    if (!Number.isInteger(s.minutes) || s.minutes <= 0) {
      throw new Error(`Freshlog sent an invalid length for session ${s.id}.`);
    }
    if (!Number.isInteger(s.centsPerHour) || s.centsPerHour < 0) {
      throw new Error(`Freshlog sent an invalid rate for session ${s.id}.`);
    }
    now.set(s.id, s);
  }
  const past = new Map<string, BilledLine[]>();
  for (const b of billed) {
    past.set(b.sessionId, [...(past.get(b.sessionId) ?? []), b]);
  }

  const lines: HoursLine[] = [];
  const ids = new Set([...now.keys(), ...past.keys()]);
  for (const id of ids) {
    const session = now.get(id) ?? null;
    const history = past.get(id) ?? [];
    const payableMinutes = session?.minutes ?? 0;
    const billedMinutes = history.reduce((sum, b) => sum + b.minutes, 0);
    // What is held, net, at each rate. Reversals carry the rate they reverse,
    // so a rate whose minutes net to zero is fully settled and drops out.
    const heldAt = new Map<number, number>();
    for (const b of history) {
      heldAt.set(b.centsPerHour, (heldAt.get(b.centsPerHour) ?? 0) + b.minutes);
    }
    for (const [rate, minutes] of heldAt) if (minutes === 0) heldAt.delete(rate);
    if ([...heldAt.values()].some((m) => m < 0)) {
      throw new Error(
        `Session ${id} has more minutes reversed than were ever billed at one rate — the billing history is inconsistent.`,
      );
    }
    const latest = history[history.length - 1];
    const label = session ? labelsOf(session) : latest;

    const repriced =
      session !== null &&
      billedMinutes > 0 &&
      [...heldAt.keys()].some((rate) => rate !== session.centsPerHour);

    if (repriced) {
      // Reverse everything held, at the rates it was held at, then bill the
      // payable minutes afresh at today's rate.
      for (const [rate, minutes] of heldAt) {
        lines.push({ ...label, minutes: -minutes, centsPerHour: rate, kind: "REPRICE" });
      }
      lines.push({
        ...label,
        minutes: payableMinutes,
        centsPerHour: session.centsPerHour,
        kind: "REPRICE",
      });
      continue;
    }

    const diff = payableMinutes - billedMinutes;
    if (diff > 0) {
      lines.push({
        ...label,
        minutes: diff,
        centsPerHour: session!.centsPerHour,
        kind: billedMinutes === 0 ? "NEW" : "MORE",
      });
    } else if (diff < 0) {
      // All held minutes are at one rate here (otherwise it was repriced, or
      // the session is gone — then reverse rate by rate, newest rate first).
      let toReverse = -diff;
      const rates = [...heldAt.keys()].sort(
        (a, b) =>
          lastIndexOfRate(history, b) - lastIndexOfRate(history, a),
      );
      for (const rate of rates) {
        if (toReverse === 0) break;
        const take = Math.min(toReverse, heldAt.get(rate)!);
        lines.push({
          ...label,
          minutes: -take,
          centsPerHour: rate,
          kind: session ? "LESS" : "REMOVED",
        });
        toReverse -= take;
      }
    }
  }

  lines.sort(
    (a, b) =>
      a.sessionDate.localeCompare(b.sessionDate) ||
      a.sessionId.localeCompare(b.sessionId) ||
      a.minutes - b.minutes,
  );
  const minuteCents = lines.reduce((sum, l) => sum + l.minutes * l.centsPerHour, 0);
  return {
    lines,
    minuteCents,
    salary: dollarsFromMinuteCents(minuteCents),
    minutes: lines.reduce((sum, l) => sum + l.minutes, 0),
  };
}

function lastIndexOfRate(history: BilledLine[], rate: number): number {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].centsPerHour === rate) return i;
  }
  return -1;
}

/**
 * The pay-time check. Every session this request billed must still be payable
 * for at least as many minutes as live requests have billed for it, at the rate
 * it was billed at — otherwise paying would pay for time Freshlog no longer
 * shows. Returns the reasons, empty when it is safe to pay.
 *
 * `billed` is every live line for the request's sessions (this request's
 * included). `missed` is the ids Freshlog now lists as missed: such a session
 * is not payable, so it is refused like a vanished one, but in its own words.
 */
export function hoursDrift(
  requestLines: { sessionId: string; sessionDate: string; student: string }[],
  payable: PayableSession[],
  billed: BilledLine[],
  missed: ReadonlySet<string> = new Set(),
): string[] {
  const now = new Map(payable.map((s) => [s.id, s]));
  const reasons: string[] = [];
  const seen = new Set<string>();
  for (const line of requestLines) {
    if (seen.has(line.sessionId)) continue;
    seen.add(line.sessionId);
    const session = now.get(line.sessionId);
    const lines = billed.filter((b) => b.sessionId === line.sessionId);
    const held = lines.reduce((sum, b) => sum + b.minutes, 0);
    const what = `the ${line.sessionDate} session with ${line.student}`;
    if (held <= 0) continue; // a reversal: paying it can only pay less
    if (!session && missed.has(line.sessionId)) {
      reasons.push(
        `Freshlog now marks ${what} as missed by the student, and missed sessions aren't paid for now.`,
      );
    } else if (!session) {
      reasons.push(`Freshlog no longer shows ${what}.`);
    } else if (session.minutes < held) {
      reasons.push(
        `Freshlog now shows ${session.minutes} min for ${what}, but ${held} min were billed.`,
      );
    } else if (heldAtOtherRate(lines, session.centsPerHour)) {
      reasons.push(`The rate for ${what} changed in Freshlog after it was billed.`);
    }
  }
  return reasons;
}

/** Whether any minutes are still held, net, at a rate other than `rate`. */
function heldAtOtherRate(lines: BilledLine[], rate: number): boolean {
  const heldAt = new Map<number, number>();
  for (const b of lines) {
    heldAt.set(b.centsPerHour, (heldAt.get(b.centsPerHour) ?? 0) + b.minutes);
  }
  return [...heldAt].some(([r, minutes]) => r !== rate && minutes !== 0);
}

/** "2 h 05 min", "45 min", "−1 h 30 min". */
export function formatMinutes(minutes: number): string {
  const sign = minutes < 0 ? "−" : "";
  const abs = Math.abs(minutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  if (h === 0) return `${sign}${m} min`;
  return `${sign}${h} h${m ? ` ${String(m).padStart(2, "0")} min` : ""}`;
}

/** "$20.00/h" */
export function formatRate(centsPerHour: number): string {
  return `$${(centsPerHour / 100).toFixed(2)}/h`;
}

/** Exact cents shown to the cent: "$12.50", "−$3.33". */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? "−" : "";
  const rounded = Math.round(Math.abs(cents));
  return `${sign}$${Math.floor(rounded / 100).toLocaleString("en-US")}.${String(rounded % 100).padStart(2, "0")}`;
}

export const HOURS_LINE_KIND_LABEL: Record<HoursLineKind, string> = {
  NEW: "",
  MORE: "More minutes after it was billed",
  LESS: "Fewer minutes after it was billed",
  REMOVED: "Voided, removed or marked missed after it was billed",
  REPRICE: "Rate changed after it was billed",
};

// ----- Adjustments (lib/hoursAdjust.ts) -----

/** The largest single change a lead may approve, whole USD. */
export const MAX_ADJUSTMENT = 100_000;

/** Parse a signed whole-dollar amount: "+40", "-15", "40". */
export function parseAdjustmentAmount(raw: string): number | null {
  const text = raw.trim().replace(/^\+/, "").replace("−", "-");
  if (!/^-?\d+$/.test(text)) return null;
  const n = Number(text);
  if (n === 0 || Math.abs(n) > MAX_ADJUSTMENT) return null;
  return n;
}

/** "+$40", "−$15" */
export function signedMoney(n: number): string {
  return `${n < 0 ? "−" : "+"}$${Math.abs(n).toLocaleString("en-US")}`;
}
