// Server-only: everybody Freshlog pays by the hour, matched to the FreshWeek
// account their hours file under, as /payroll/hours shows them.
//
// It asks nobody's permission: the caller has checked canSeeAllPayroll and that
// payroll is open to them.

import {
  fetchRatedMentors,
  freshlogConfigured,
  FreshlogUnavailable,
} from "@/lib/freshlog/client";
import type { MentorSummary } from "@/lib/freshlog/contract";
import { freshlogEmailOf } from "@/lib/hoursBilling";
import { hoursStartFor } from "@/lib/hoursPay";
import { prisma } from "@/lib/prisma";

export async function loadHourlyMentors() {
  let mentors: MentorSummary[] | null = null;
  let problem: string | null = null;
  if (!freshlogConfigured()) {
    problem =
      "Freshlog isn't connected (FRESHLOG_URL and FRESHLOG_API_SECRET are unset), so everyone files their salary by hand.";
  } else {
    try {
      mentors = await fetchRatedMentors();
    } catch (e) {
      if (!(e instanceof FreshlogUnavailable)) throw e;
      problem = e.message;
    }
  }

  const users = await prisma.user.findMany({
    // Everyone who can file: in a department (company addresses are approved
    // without an approval row, so approvedAt isn't a filter here).
    where: { memberships: { some: {} } },
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      email: true,
      freshlogEmail: true,
      memberships: { select: { role: true } },
      payrollSubmissions: {
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          status: true,
          hoursPay: true,
          period: { select: { year: true, month: true } },
        },
      },
    },
  });
  // Normally one account per Freshlog email; more is a clash that blocks them
  // all from filing by the hour (lib/hoursBilling.ts freshlogEmailClash).
  const byFreshlogEmail = new Map<string, typeof users>();
  for (const u of users) {
    const e = freshlogEmailOf(u);
    if (e) byFreshlogEmail.set(e, [...(byFreshlogEmail.get(e) ?? []), u]);
  }

  const rows = (mentors ?? []).map((m) => {
    const matches = byFreshlogEmail.get(m.email) ?? [];
    const clash = matches.length > 1 ? matches : null;
    const user = matches.length === 1 ? matches[0] : null;
    // Hourly pay itself starts on HOURS_PAY_FROM, whatever the rate's date.
    const paidFrom = hoursStartFor([{ effectiveFrom: m.paidFrom }])!;
    const [fromYear, fromMonth] = paidFrom.split("-").map(Number);
    const covered = (p: { year: number; month: number }) =>
      p.year > fromYear || (p.year === fromYear && p.month >= fromMonth);
    const lead = user ? user.memberships.some((x) => x.role === "LEAD") : false;
    const byHand =
      user && !lead
        ? user.payrollSubmissions.filter(
            (s) => !s.hoursPay && s.status !== "EXPIRED" && covered(s.period),
          )
        : [];
    return {
      m,
      paidFrom,
      user,
      lead,
      clash,
      byHand,
      latest: user?.payrollSubmissions[0] ?? null,
    };
  });
  const attention = rows.filter((r) => !r.user || r.byHand.length > 0).length;

  return { mentors, problem, users, rows, attention };
}
