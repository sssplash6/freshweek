// Server-only: the live hours-pay card's figures, for one person — the card
// on FreshWeek's dashboard, and the same card on Freshlog's mentor home, which
// asks for them at /api/hours/v1/live (see src/shared/hours-live/view.ts). Asks
// Freshlog for their sessions now and marks each one against FreshWeek's books
// (paid, filed, not yet filed), so a mentor can watch this month's pay build
// up as they log. Read-only: nothing here bills or stores anything — filing
// does that (lib/hoursBilling.ts), and works the amount out afresh.
//
// Sessions a student missed are not paid for now. Freshlog sends them in a
// list of their own; here they go to the card with the status "missed" and no
// rate, so the card can say their time apart and count it in nothing.
//
// Who sees it is who files by the hour: a mentor with a Freshlog rate who
// leads no department (lib/hoursBilling.ts hoursSourceFor). A rate that
// starts later still shows, as "starts counting on …".

import { prisma } from "@/lib/prisma";
import { fetchMentorHours, freshlogConfigured, FreshlogUnavailable } from "@/lib/freshlog/client";
import type { HoursMentor } from "@/lib/freshlog/contract";
import {
  billFor,
  freshlogClashReason,
  freshlogEmailClash,
  freshlogEmailOf,
  handFiledMonths,
  hasHoursHistory,
  isDepartmentLead,
} from "@/lib/hoursBilling";
import { hoursStartFor } from "@/lib/hoursPay";
import { sessionStatus, type LiveHours } from "@/shared/hours-live/view";
import { tashkentTodayYmd } from "@/lib/dailyReportTypes";
import { isPayrollOpenFor } from "@/lib/payrollTypes";

/** The cookie that remembers a viewer hid the dashboard's hours-pay card. */
export const HOURS_CARD_COOKIE = "fw_hours_widget";

export async function liveHoursFor(
  user: { id: string; email: string | null; freshlogEmail: string | null },
  now: Date = new Date(),
): Promise<LiveHours> {
  if (!freshlogConfigured() || !isPayrollOpenFor(user.email)) return { state: "none" };
  if (await isDepartmentLead(prisma, user.id)) return { state: "none" };
  const email = freshlogEmailOf(user);
  if (!email) return { state: "none" };

  let mentor: HoursMentor | null;
  try {
    mentor = await fetchMentorHours(email);
  } catch (e) {
    if (!(e instanceof FreshlogUnavailable)) throw e;
    // Not "none": a mentor whose widget is already up keeps its last figures
    // and says it couldn't refresh, rather than vanishing for an outage.
    return { state: "unavailable", message: e.message };
  }
  if (!mentor || mentor.rates.length === 0) {
    if (await hasHoursHistory(prisma, user.id)) {
      return {
        state: "blocked",
        message: mentor
          ? `You've been paid by your Freshlog hours before, but Freshlog has no hourly rate for ${email} any more. Ask finance.`
          : `You've been paid by your Freshlog hours before, but Freshlog has no account for ${email} any more. Ask finance.`,
      };
    }
    return { state: "none" };
  }
  if (await freshlogEmailClash(prisma, user.id, email)) {
    return { state: "blocked", message: freshlogClashReason(email) };
  }

  const startsOn = hoursStartFor(mentor.rates)!;
  const [rows, typedMonths] = await Promise.all([
    prisma.payrollHoursLine.findMany({
      where: { submission: { userId: user.id, status: { not: "EXPIRED" } } },
      select: { sessionId: true, minutes: true, submission: { select: { status: true } } },
    }),
    handFiledMonths(prisma, user.id),
  ]);
  const lines = rows.map((r) => ({
    sessionId: r.sessionId,
    minutes: r.minutes,
    paid: r.submission.status === "PROCESSED",
  }));

  // The figure the next request would carry — the same call filing makes.
  let next: { salary: number; minutes: number } | null = null;
  try {
    const bill = await billFor(prisma, { userId: user.id, mentor });
    next = { salary: bill.salary, minutes: bill.minutes };
  } catch (e) {
    console.error("[hours-live] next request preview failed", e);
  }

  return {
    state: "ok",
    data: {
      generatedAt: now.toISOString(),
      today: tashkentTodayYmd(now),
      startsOn,
      rates: mentor.rates,
      sessions: [
        ...mentor.sessions.map((s) => ({
          id: s.id,
          date: s.date,
          minutes: s.minutes,
          centsPerHour: s.centsPerHour,
          student: s.student,
          program: s.program,
          noShow: s.noShow,
          extra: s.extra,
          disputed: s.disputed,
          status: sessionStatus(s, lines, typedMonths),
        })),
        ...mentor.missed.map((s) => ({
          id: s.id,
          date: s.date,
          minutes: s.minutes,
          centsPerHour: 0,
          student: s.student,
          program: s.program,
          noShow: true,
          extra: s.extra,
          disputed: s.disputed,
          status: "missed" as const,
        })),
      ]
        .filter((s) => s.date >= startsOn)
        .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)),
      next,
    },
  };
}

/** The same for a signed-in user id; never throws (the dashboard must load). */
export async function liveHoursForUserId(userId: string): Promise<LiveHours> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, freshlogEmail: true },
    });
    if (!user) return { state: "none" };
    return await liveHoursFor(user);
  } catch (e) {
    console.error("[hours-live] failed", e);
    return { state: "unavailable", message: "Something went wrong reading your hours." };
  }
}
