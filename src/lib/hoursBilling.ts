// Server-only: Freshlog hours meet FreshWeek's books. Fetches what Freshlog
// says is payable (lib/freshlog/client.ts), reads what live requests have
// already billed (PayrollHoursLine), and hands both to the pure arithmetic in
// lib/hoursPay.ts. Nothing here decides an amount on its own.
//
// Missed sessions are not paid for now: Freshlog keeps them out of
// `mentor.sessions`, so nothing below can bill one. `mentor.missed` is read
// only to show them apart (lib/hoursLive.ts, lib/hoursViews.ts) and to word
// the pay-time refusal.
//
// Who is paid by the hour: MENTORS with a rate in Freshlog, and nobody else.
// Finance, tech and everyone who doesn't mentor have no rate and file exactly
// as before. Department leads keep a typed salary even when they mentor (the
// founders' rule, 2026-11-26), so any lead seat wins over a Freshlog rate. Two guards stop the rest from going quietly wrong:
//
//   • Freshlog unreachable. Someone who has been paid by the hour before is
//     refused (their base salary can't be known); anyone else files by hand as
//     always, because holding the whole company's pay hostage to one service
//     would be worse. /payroll/hours lists anyone rated in Freshlog who filed
//     by hand for a month their hours cover, so finance sees it.
//   • Freshlog stops knowing someone it used to pay (account renamed or
//     deleted). Reading that as "no sessions" would reverse every session ever
//     billed, so they are refused and told to see finance.

import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import type { HoursMentor } from "@/lib/freshlog/contract";
import {
  fetchMentorHours,
  freshlogConfigured,
  FreshlogUnavailable,
} from "@/lib/freshlog/client";
import {
  billHours,
  hoursDrift,
  HOURS_PAY_FROM,
  type BilledLine,
  type HoursBill,
  type HoursLine,
} from "@/lib/hoursPay";

type Db = Prisma.TransactionClient | typeof prisma;

/** The email a FreshWeek account's hours are looked up under in Freshlog. */
export function freshlogEmailOf(user: {
  email: string | null;
  freshlogEmail: string | null;
}): string | null {
  return (user.freshlogEmail ?? user.email)?.trim().toLowerCase() || null;
}

/**
 * Every live billed line that bears on this mentor: lines for any of
 * `sessionIds` whoever filed them (a session is billed once, full stop), plus
 * every line on this user's own requests (so a session gone from Freshlog is
 * still seen, and reversed). Live = on a request that hasn't EXPIRED.
 * Oldest first, which is the order reversals unwind in.
 */
export async function liveBilledLines(
  db: Db,
  opts: { userId: string; sessionIds: string[]; excludeSubmissionId?: string | null },
): Promise<BilledLine[]> {
  const rows = await db.payrollHoursLine.findMany({
    where: {
      submission: {
        status: { not: "EXPIRED" },
        ...(opts.excludeSubmissionId ? { id: { not: opts.excludeSubmissionId } } : {}),
      },
      OR: [
        { sessionId: { in: opts.sessionIds } },
        { submission: { userId: opts.userId } },
      ],
    },
    orderBy: [{ submission: { createdAt: "asc" } }, { position: "asc" }, { id: "asc" }],
  });
  return rows.map(toBilledLine);
}

export function toBilledLine(row: {
  sessionId: string;
  minutes: number;
  centsPerHour: number;
  sessionDate: Date;
  loggedAt: Date;
  student: string;
  program: string;
  noShow: boolean;
  extra: boolean;
  disputed: boolean;
}): BilledLine {
  return {
    sessionId: row.sessionId,
    minutes: row.minutes,
    centsPerHour: row.centsPerHour,
    sessionDate: row.sessionDate.toISOString().slice(0, 10),
    loggedAt: row.loggedAt.toISOString(),
    student: row.student,
    program: row.program,
    noShow: row.noShow,
    extra: row.extra,
    disputed: row.disputed,
  };
}

/** Whether this person has ever been billed by the hour (on a live request). */
export async function hasHoursHistory(db: Db, userId: string): Promise<boolean> {
  const n = await db.payrollHoursLine.count({
    where: { submission: { userId, status: { not: "EXPIRED" } } },
  });
  if (n > 0) return true;
  // A request filed by the hour with no sessions at all still counts.
  return (
    (await db.payrollSubmission.count({
      where: { userId, hoursPay: true, status: { not: "EXPIRED" } },
    })) > 0
  );
}

/**
 * Whether any OTHER account that can file payroll looks its hours up under
 * this same Freshlog email. Linking refuses that, but it can still arise: a
 * new account signs up with an address finance had already linked to someone
 * else. Two accounts on one Freshlog email would race each other's filings
 * (each holds only its own lock) and could bill one session twice, so neither
 * files by the hour until finance links one of them elsewhere.
 */
export async function freshlogEmailClash(
  db: Db,
  userId: string,
  email: string,
): Promise<boolean> {
  return (
    (await db.user.count({
      where: {
        id: { not: userId },
        // Anyone in a department can file (company addresses need no
        // approval row), so approval is deliberately not part of this.
        memberships: { some: {} },
        OR: [
          { freshlogEmail: email },
          { freshlogEmail: null, email: { equals: email, mode: "insensitive" } },
        ],
      },
    })) > 0
  );
}

export function freshlogClashReason(email: string): string {
  return `Another FreshWeek account also takes its hours from ${email} in Freshlog, so FreshWeek can't tell whose they are. Ask finance to link the right account before you file.`;
}

/**
 * What Freshlog says about one person, for filing:
 *
 *   off         the integration isn't configured — file by hand, as always
 *   manual      not paid by the hour — file by hand
 *   hourly      paid by the hour; `mentor` is Freshlog's answer
 *   blocked     can't file now; `reason` says why, in words for the filer
 */
export type HoursSource =
  | { state: "off" }
  | { state: "manual" }
  | { state: "hourly"; mentor: HoursMentor }
  | { state: "blocked"; reason: string };

/**
 * Department leads are never paid by the hour, mentoring or not: their salary
 * is typed, as before. Any LEAD seat in FreshWeek counts, mini departments
 * included — "dep leads don't do hourly" (founders, 2026-11-26).
 */
export async function isDepartmentLead(db: Db, userId: string): Promise<boolean> {
  return (await db.departmentMembership.count({ where: { userId, role: "LEAD" } })) > 0;
}

export async function hoursSourceFor(
  db: Db,
  user: { id: string; email: string | null; freshlogEmail: string | null },
  period: { year: number; month: number },
): Promise<HoursSource> {
  if (!freshlogConfigured()) return { state: "off" };
  if (await isDepartmentLead(db, user.id)) return { state: "manual" };
  const email = freshlogEmailOf(user);
  if (!email) return { state: "manual" };
  let mentor: HoursMentor | null;
  try {
    mentor = await fetchMentorHours(email);
  } catch (e) {
    if (!(e instanceof FreshlogUnavailable)) throw e;
    if (await hasHoursHistory(db, user.id)) {
      return {
        state: "blocked",
        reason: `Your base salary comes from your Freshlog hours, and FreshWeek can't reach Freshlog right now (${e.message}) Try again in a few minutes; if it keeps failing, tell finance.`,
      };
    }
    return { state: "manual" };
  }
  if (!mentor || mentor.rates.length === 0) {
    if (await hasHoursHistory(db, user.id)) {
      return {
        state: "blocked",
        reason: mentor
          ? `You've been paid by your Freshlog hours before, but Freshlog has no hourly rate for ${email} any more. Ask finance to sort this out before you file.`
          : `You've been paid by your Freshlog hours before, but Freshlog has no account for ${email} any more. Ask finance to link your account before you file.`,
      };
    }
    return { state: "manual" };
  }
  // A rate set ahead of time (a new mentor starting next month) doesn't make
  // THIS month hourly: it would bill nothing and override the salary they
  // are owed by hand. Once someone has been paid by the hour, though, they
  // stay hourly, so corrections to what was billed still reach them.
  if (!rateCoversMonth(mentor, period) && !(await hasHoursHistory(db, user.id))) {
    return { state: "manual" };
  }
  if (await freshlogEmailClash(db, user.id, email)) {
    return { state: "blocked", reason: freshlogClashReason(email) };
  }
  return { state: "hourly", mentor };
}

/**
 * Whether pay by the hour has started by the end of this month: the mentor's
 * rate has started, and so has hourly pay itself (HOURS_PAY_FROM). A month
 * that ends before 1 December 2026 is never hourly.
 */
export function rateCoversMonth(
  mentor: HoursMentor,
  period: { year: number; month: number },
): boolean {
  const lastDay = new Date(Date.UTC(period.year, period.month, 0)).toISOString().slice(0, 10);
  if (lastDay < HOURS_PAY_FROM) return false;
  return mentor.rates.some((r) => r.effectiveFrom <= lastDay);
}

/** The bill for a filing: Freshlog's answer against the live lines in `db`. */
export async function billFor(
  db: Db,
  opts: { userId: string; mentor: HoursMentor; excludeSubmissionId?: string | null },
): Promise<HoursBill> {
  const billed = await liveBilledLines(db, {
    userId: opts.userId,
    sessionIds: opts.mentor.sessions.map((s) => s.id),
    excludeSubmissionId: opts.excludeSubmissionId,
  });
  const byHand = await handFiledMonths(db, opts.userId, opts.excludeSubmissionId);
  const billedIds = new Set(billed.map((b) => b.sessionId));
  // A month this person filed by hand was paid by its typed salary — as a
  // department lead, or while Freshlog was down — so its sessions are never
  // billed by the hour afterwards (that would pay them twice). Nor is anything
  // held before hourly pay began (HOURS_PAY_FROM): typed salaries paid for it.
  // Sessions already billed keep reconciling as usual.
  const payable = opts.mentor.sessions.filter(
    (s) =>
      billedIds.has(s.id) ||
      (s.date >= HOURS_PAY_FROM && !byHand.has(s.date.slice(0, 7))),
  );
  return billHours(payable, billed);
}

/** The months ("YYYY-MM") this person has a live request filed by hand for. */
export async function handFiledMonths(
  db: Db,
  userId: string,
  excludeSubmissionId?: string | null,
): Promise<Set<string>> {
  const rows = await db.payrollSubmission.findMany({
    where: {
      userId,
      hoursPay: false,
      status: { notIn: ["EXPIRED", "DRAFT"] },
      ...(excludeSubmissionId ? { id: { not: excludeSubmissionId } } : {}),
    },
    select: { period: { select: { year: true, month: true } } },
  });
  return new Set(
    rows.map((r) => `${r.period.year}-${String(r.period.month).padStart(2, "0")}`),
  );
}

/** Write a bill's lines onto a request, replacing any it had. */
export async function writeHoursLines(
  tx: Prisma.TransactionClient,
  submissionId: string,
  lines: HoursLine[],
): Promise<void> {
  await tx.payrollHoursLine.deleteMany({ where: { submissionId } });
  if (lines.length === 0) return;
  await tx.payrollHoursLine.createMany({
    data: lines.map((l, i) => ({
      submissionId,
      sessionId: l.sessionId,
      sessionDate: new Date(`${l.sessionDate}T00:00:00.000Z`),
      loggedAt: new Date(l.loggedAt),
      minutes: l.minutes,
      centsPerHour: l.centsPerHour,
      student: l.student,
      program: l.program,
      noShow: l.noShow,
      extra: l.extra,
      disputed: l.disputed,
      kind: l.kind,
      position: i + 1,
    })),
  });
}

/** Sum of APPROVED adjustments on a request, whole USD. */
export async function approvedAdjustmentsTotal(
  db: Db,
  submissionId: string,
): Promise<number> {
  const agg = await db.payrollHoursAdjustment.aggregate({
    where: { submissionId, status: "APPROVED" },
    _sum: { amount: true },
  });
  return agg._sum.amount ?? 0;
}

/**
 * The pay-time check, run before any money moves for an hours request:
 * Freshlog must still show every session the request billed, for at least the
 * minutes and at the rate billed. Network first, then the DB read; returns the
 * reasons to refuse, empty when it's safe. A request not paid by the hour, or
 * whose lines are all reversals, needs nothing from Freshlog.
 */
export async function hoursPayCheck(submissionId: string): Promise<string[]> {
  const sub = await prisma.payrollSubmission.findUnique({
    where: { id: submissionId },
    select: {
      id: true,
      hoursPay: true,
      user: { select: { id: true, email: true, freshlogEmail: true } },
      hoursLines: {
        orderBy: { position: "asc" },
        select: { sessionId: true, sessionDate: true, student: true, minutes: true },
      },
    },
  });
  if (!sub || !sub.hoursPay) return [];
  const pending = await prisma.payrollHoursAdjustment.findFirst({
    where: { submissionId: sub.id, status: "PENDING" },
    select: { id: true },
  });
  if (pending) {
    return ["The filer asked for a change to their hours salary and it hasn't been decided yet."];
  }
  const positive = sub.hoursLines.filter((l) => l.minutes > 0);
  if (positive.length === 0) return [];

  const email = freshlogEmailOf(sub.user);
  if (!email) return ["This request is paid by Freshlog hours but its filer has no email to look them up by."];
  let mentor: HoursMentor | null;
  try {
    mentor = await fetchMentorHours(email);
  } catch (e) {
    if (e instanceof FreshlogUnavailable) {
      return [`Its hours can't be checked against Freshlog right now (${e.message}) Try again shortly.`];
    }
    throw e;
  }
  const payable = mentor?.sessions ?? [];
  const missed = new Set((mentor?.missed ?? []).map((s) => s.id));
  const billed = await liveBilledLines(prisma, {
    userId: sub.user.id,
    sessionIds: positive.map((l) => l.sessionId),
  });
  // Only lines for this request's sessions matter to the check.
  const ids = new Set(positive.map((l) => l.sessionId));
  return hoursDrift(
    positive.map((l) => ({
      sessionId: l.sessionId,
      sessionDate: l.sessionDate.toISOString().slice(0, 10),
      student: l.student,
    })),
    payable,
    billed.filter((b) => ids.has(b.sessionId)),
    missed,
  );
}

/**
 * Whether a later live request of this person's has billed hours on top of
 * this one. Undoing this one's payment then could leave the later request's
 * reversals pointing at minutes nobody was paid for, so it is refused (the
 * correction goes on the next request instead).
 */
export async function laterHoursRequestExists(
  db: Db,
  submissionId: string,
): Promise<boolean> {
  const sub = await db.payrollSubmission.findUnique({
    where: { id: submissionId },
    select: { userId: true, createdAt: true, hoursPay: true },
  });
  if (!sub || !sub.hoursPay) return false;
  return (
    (await db.payrollSubmission.count({
      where: {
        userId: sub.userId,
        hoursPay: true,
        status: { not: "EXPIRED" },
        createdAt: { gt: sub.createdAt },
      },
    })) > 0
  );
}
