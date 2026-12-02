import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { assertApproved } from "@/lib/approval";
import { prisma } from "@/lib/prisma";
import { BackLink } from "@/app/_components/BackLink";
import { canSeeAllPayroll, isFinance } from "@/lib/payroll";
import { fetchRatedMentors, freshlogConfigured, FreshlogUnavailable } from "@/lib/freshlog/client";
import { freshlogEmailOf } from "@/lib/hoursBilling";
import { formatMinutes, formatRate, hoursStartFor } from "@/lib/hoursPay";
import { isPayrollOpenFor, payrollPeriodLabel, PAYROLL_STATUS_LABEL } from "@/lib/payrollTypes";
import type { MentorSummary } from "@/lib/freshlog/contract";
import { LinkForm } from "./LinkForm";

export const metadata: Metadata = { title: "Freshlog hours · Payroll" };

/**
 * Finance's view of mentor pay from Freshlog: everyone Freshlog pays by the
 * hour, which FreshWeek account (if any) their hours file under, and anything
 * that needs a human:
 *
 *   • no FreshWeek account — their hours are owed but nobody can file them;
 *   • filed by hand for a month their Freshlog rate covers (Freshlog was down
 *     at their first filing) — that month's sessions are never billed by the
 *     hour, so finance checks the typed salary covered them;
 *   • department leads are listed but file a typed salary, so their rate is
 *     unused (lib/hoursBilling.ts isDepartmentLead).
 */
export default async function FreshlogHoursPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/signin");
  await assertApproved(session.user);
  if (!isPayrollOpenFor(session.user.email) || !canSeeAllPayroll(session.user.email)) {
    redirect("/payroll");
  }
  const finance = isFinance(session.user.email);

  let mentors: MentorSummary[] | null = null;
  let problem: string | null = null;
  if (!freshlogConfigured()) {
    problem = "Freshlog isn't connected (FRESHLOG_URL and FRESHLOG_API_SECRET are unset), so everyone files their salary by hand.";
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
    const byHand = user && !lead
      ? user.payrollSubmissions.filter(
          (s) => !s.hoursPay && s.status !== "EXPIRED" && covered(s.period),
        )
      : [];
    return { m, paidFrom, user, lead, clash, byHand, latest: user?.payrollSubmissions[0] ?? null };
  });
  const attention = rows.filter((r) => !r.user || r.byHand.length > 0).length;

  return (
    <div className="mx-auto w-full max-w-4xl flex-1 px-4 py-8">
      <header className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="mt-1 text-2xl font-bold text-ink">Freshlog hours</h1>
          <p className="mt-1 text-sm text-muted-fg">
            Mentors Freshlog pays by the hour. Their base salary is their logged
            hours, filled in when they file; the rate is set in Freshlog.
          </p>
        </div>
        <BackLink href="/payroll/panel" label="Payroll panel" />
      </header>

      {problem && (
        <div className="mb-5 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">{problem}</div>
      )}

      {mentors && (
        <section className="rounded-xl border border-line bg-surface p-4 sm:p-5">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="text-sm font-semibold text-ink">{mentors.length} paid by the hour</h2>
            {attention > 0 && (
              <span className="text-xs font-semibold text-amber-700">{attention} need attention</span>
            )}
          </div>
          {mentors.length === 0 ? (
            <p className="mt-2 text-sm text-muted-fg">Nobody has an hourly rate in Freshlog yet.</p>
          ) : (
            <ul className="mt-3 flex flex-col">
              {rows.map(({ m, paidFrom, user, lead, clash, byHand, latest }) => (
                <li key={m.email} className="flex flex-wrap items-start justify-between gap-3 border-t border-line py-2.5 text-sm first:border-t-0">
                  <div className="min-w-0">
                    <p className="font-medium text-ink">{m.name ?? m.email}</p>
                    <p className="text-xs text-muted-fg">
                      {m.email} ·{" "}
                      {m.centsPerHour > 0 ? formatRate(m.centsPerHour) : "rate not started yet"} · paid by
                      the hour from {paidFrom} ·{" "}
                      {formatMinutes(m.payableMinutes)} attended since {m.paidFrom}
                      {m.missedMinutes > 0 && (
                        <> · {formatMinutes(m.missedMinutes)} missed, not paid</>
                      )}
                      {m.paidFrom < paidFrom && <> (anything before {paidFrom} isn&rsquo;t billed)</>}
                    </p>
                    {clash ? (
                      <p className="mt-1 text-xs font-semibold text-amber-700">
                        {clash.map((u) => u.name ?? u.email).join(" and ")} both take their hours from this
                        Freshlog email, so neither can file by the hour. Link the one who isn&rsquo;t this
                        mentor to a different Freshlog email below.
                      </p>
                    ) : (
                      !user && (
                        <p className="mt-1 text-xs font-semibold text-amber-700">
                          No FreshWeek account files these hours. Link one below, or have them sign up.
                        </p>
                      )
                    )}
                    {lead && (
                      <p className="mt-1 text-xs text-muted-fg">
                        Department lead: files a typed salary as before, so this Freshlog rate isn&rsquo;t
                        used. Months filed as a lead are never billed by the hour later.
                      </p>
                    )}
                    {byHand.map((s) => (
                      <p key={s.id} className="mt-1 text-xs font-semibold text-amber-700">
                        Filed {payrollPeriodLabel(s.period.year, s.period.month)} by hand, so that
                        month&rsquo;s Freshlog sessions are never billed by the hour. Unless they were a
                        lead then, check the typed salary covered them.
                      </p>
                    ))}
                  </div>
                  <div className="shrink-0 text-right text-xs text-muted-fg">
                    {user ? (
                      <>
                        <p className="text-ink">{user.name ?? user.email}</p>
                        {latest && (
                          <p>
                            {payrollPeriodLabel(latest.period.year, latest.period.month)} ·{" "}
                            {PAYROLL_STATUS_LABEL[latest.status]}
                            {latest.hoursPay ? " · by hours" : " · by hand"}
                          </p>
                        )}
                      </>
                    ) : (
                      <p>—</p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {finance && (
        <section className="mt-5 rounded-xl border border-line bg-surface p-4 sm:p-5">
          <h2 className="text-sm font-semibold text-ink">Link a different Freshlog email</h2>
          <p className="mt-1 mb-3 text-xs text-muted-fg">
            For someone who mentors in Freshlog under another address. Only before
            they&rsquo;ve been paid by the hour: changing it afterwards would
            reverse every session already paid.
          </p>
          <LinkForm
            users={users.map((u) => ({
              id: u.id,
              label: u.name ?? u.email ?? u.id,
              freshlogEmail: u.freshlogEmail,
            }))}
          />
        </section>
      )}
    </div>
  );
}
