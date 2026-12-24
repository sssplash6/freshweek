import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "Admin" };
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { assertApproved } from "@/lib/approval";
import { isAdmin } from "@/lib/admin";
import { goalPercent, isGoalComplete, weekPercent } from "@/lib/progress";
import { getWeekBounds } from "@/lib/weeks";
import { currentMeetingSlot } from "@/lib/meetings";
import { currentSubmissionCycle } from "@/lib/lateness";
import {
  adminAssignedTasks,
  adminTeam,
  lastCycleWeek,
  outstandingFines,
  performanceHistory,
  periodStats as statsOf,
  recentBonuses as loadRecentBonuses,
  recentFeedback,
  recentFines,
  recentLateWeeks,
  recentMondayMeetings,
  sweepTeamFines,
  thisCycleWeek,
  thisMondayMeeting,
  type PeriodGoal,
} from "@/lib/adminPanel";
import { pendingSignups } from "@/lib/pendingSignups";
import {
  formatDateTimeTz,
  formatStamp,
  formatYmd,
  toStamp,
  toYmd,
} from "@/lib/dates";
import { formatMoney, PENALTY_LABEL } from "@/lib/penalties";
import { resolveAvatar } from "@/lib/avatar";
import { departmentLine, isExpectedLead } from "@/lib/team";
import { monthLabel } from "@/lib/months";
import { AdminTabs, type AdminTab } from "./_components/AdminTabs";
import { AssignedTasksPanel } from "./_components/AssignedTasksPanel";
import { CollapsibleSection } from "./_components/CollapsibleSection";
import { AdminUserList, type AdminUser } from "./_components/AdminUserList";
import { PerformancePanel } from "./_components/PerformancePanel";
import { buildPerformance } from "@/lib/performance";
import { RecentBonuses } from "./_components/RecentBonuses";
import { RecentPenalties } from "./_components/RecentPenalties";
import { AttendancePanel } from "./_components/AttendancePanel";
import { AttendanceHistory } from "./_components/AttendanceHistory";
import { PendingSignups } from "@/app/department/_components/PendingSignups";

// Render week ranges by their UTC calendar date (matching how week bounds are
// stored) so the dates don't drift by the viewer's timezone.
function fmtRange(start: Date, end: Date): string {
  return `${formatYmd(toYmd(start))} – ${formatYmd(toYmd(end))}`;
}

export default async function AdminPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const session = await auth();
  // Gate: must be signed in AND an admin. Everyone else goes to the dashboard.
  if (!session?.user?.id) redirect("/signin");
  await assertApproved(session.user);
  if (!isAdmin(session.user.email)) redirect("/dashboard");

  // Late fines are brought up to date first, so they show the moment it's opened.
  await sweepTeamFines();

  const tabParam = (await searchParams).tab;
  const tab: AdminTab =
    tabParam === "previous"
      ? "previous"
      : tabParam === "month"
        ? "month"
        : tabParam === "perf"
          ? "perf"
          : "current";

  const now = new Date();
  const cycle = currentSubmissionCycle(now);

  const [
    rawUsers,
    feedback,
    lateWeeks,
    recentPenalties,
    recentBonuses,
    currentMeeting,
    recentMeetings,
    assignedTasks,
    finesTotal,
    pendingUsers,
    perfUsers,
  ] = await Promise.all([
    adminTeam(),
    recentFeedback(),
    recentLateWeeks(),
    recentFines(),
    loadRecentBonuses(),
    thisMondayMeeting(),
    recentMondayMeetings(),
    adminAssignedTasks(),
    outstandingFines(),
    // Shown above the tabs so they can't be missed on any of them.
    pendingSignups(),
    // Heavy, so only loaded when that tab is actually open.
    tab === "perf" ? performanceHistory() : null,
  ]);

  const perf = perfUsers ? buildPerformance(perfUsers, now) : null;

  const pendingRows = pendingUsers.map((u) => {
    const av = resolveAvatar(u.avatar, u.email ?? u.id);
    return {
      id: u.id,
      name: u.name ?? u.email ?? "—",
      email: u.email,
      emoji: av.emoji,
      bg: av.bg,
      joinedLabel: formatDateTimeTz(u.createdAt),
      department: u.requestedDepartment?.name ?? null,
    };
  });

  const { start: weekStart, end: weekEnd } = getWeekBounds(now);

  // Each person's admin-assigned tasks, keyed by user — shown inside their
  // expanded row (period-agnostic, same on every tab).
  const tasksByUser = new Map<string, typeof assignedTasks>();
  for (const t of assignedTasks) {
    const list = tasksByUser.get(t.userId) ?? [];
    list.push(t);
    tasksByUser.set(t.userId, list);
  }

  // Build the shared, period-agnostic AdminUser shell. The caller supplies the
  // period-specific bits (label, goals, submission/lateness) so the same row UI
  // renders for the week, next-week, and month tabs.
  function baseUser(
    u: (typeof rawUsers)[number],
    fields: {
      label: string | null;
      late: boolean;
      submittedAt: Date | null;
      notClosed?: boolean;
      aheadLabel?: string | null;
      behindLabel?: string | null;
      goals: PeriodGoal[];
    },
  ): AdminUser {
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      lead: isExpectedLead(u.memberships),
      department: departmentLine(u.memberships),
      avatar: u.avatar,
      weekLabel: fields.label,
      notClosed: fields.notClosed ?? false,
      aheadLabel: fields.aheadLabel ?? null,
      behindLabel: fields.behindLabel ?? null,
      late: fields.late,
      submittedAtLabel: fields.submittedAt
        ? formatDateTimeTz(fields.submittedAt)
        : null,
      percent: weekPercent(fields.goals),
      goalCount: fields.goals.length,
      completedCount: fields.goals.filter(isGoalComplete).length,
      penaltyTotal: u.penalties.reduce(
        (s, p) => s + (p.amount - p.paidAmount),
        0,
      ),
      penalties: u.penalties.map((p) => ({
        id: p.id,
        label: PENALTY_LABEL[p.type],
        amount: p.amount - p.paidAmount,
        // Part-paid fines are flagged so the row doesn't look like the fine
        // itself was cheaper than it was.
        partPaid: p.paidAmount > 0 ? p.paidAmount : null,
        fullAmount: p.amount,
        note: p.note,
        dateLabel: formatDateTimeTz(p.createdAt),
      })),
      bonusTotal: u.bonuses.reduce((s, b) => s + b.amount, 0),
      bonuses: u.bonuses.map((b) => ({
        id: b.id,
        amount: b.amount,
        note: b.note,
        dateLabel: formatDateTimeTz(b.createdAt),
        locked: b.payrollSubmissionId !== null,
      })),
      goals: fields.goals.map((g) => ({
        id: g.id,
        title: g.title,
        percent: goalPercent(g),
        completed: isGoalComplete(g),
        deadlineLabel: g.deadline ? formatStamp(toStamp(g.deadline)) : null,
        incompleteReason: g.incompleteReason,
        subtasks: g.subtasks.map((s) => ({
          title: s.title,
          isDone: s.isDone,
        })),
      })),
      tasks: (tasksByUser.get(u.id) ?? []).map((t) => ({
        id: t.id,
        title: t.title,
        note: t.note,
        deadlineLabel: t.deadline ? formatYmd(toYmd(t.deadline)) : null,
        done: t.completedAt != null,
      })),
    };
  }

  // Current week = the week people must have goals in for this cycle.
  const usersCurrentWeek = rawUsers.map((u) => {
    const { week, late, ahead, behind } = thisCycleWeek(u, cycle);
    return baseUser(u, {
      label: week ? fmtRange(week.startDate, week.endDate) : null,
      late,
      submittedAt: week?.submittedAt ?? null,
      aheadLabel: ahead ? fmtRange(ahead.startDate, ahead.endDate) : null,
      behindLabel: behind ? fmtRange(behind.startDate, behind.endDate) : null,
      goals: week?.goals ?? [],
    });
  });

  // Previous week = the week that just wrapped.
  const usersPreviousWeek = rawUsers.map((u) => {
    const { week, late, notClosed } = lastCycleWeek(u, cycle);
    return baseUser(u, {
      label: week ? fmtRange(week.startDate, week.endDate) : null,
      late,
      submittedAt: week?.submittedAt ?? null,
      notClosed,
      goals: week?.goals ?? [],
    });
  });

  const usersMonth = rawUsers.map((u) => {
    const m = u.months[0];
    return baseUser(u, {
      label: m ? monthLabel(m.startDate) : null,
      late: false,
      submittedAt: m?.submittedAt ?? null,
      goals: m?.goals ?? [],
    });
  });

  // This week's meeting attendance roster. Only department leads (the ops
  // director included) are expected at the Monday meeting, so only they are
  // marked — members never appear here and so can never be fined for it, and
  // neither do the heads of mini departments, who owe no meeting.
  const meetingRoster = rawUsers.filter((u) => isExpectedLead(u.memberships));
  const attStatus = new Map(
    currentMeeting?.attendances.map((a) => [a.userId, a.status]) ?? [],
  );
  const meetingFine = new Map(
    currentMeeting?.penalties.map((p) => [p.userId, p.amount]) ?? [],
  );
  const roster = meetingRoster.map((u) => {
    const av = resolveAvatar(u.avatar, u.email ?? u.id);
    return {
      id: u.id,
      name: u.name ?? u.email ?? "—",
      emoji: av.emoji,
      bg: av.bg,
      status: attStatus.get(u.id) ?? null,
      fine: meetingFine.get(u.id) ?? null,
    };
  });
  const meetingLabel = formatDateTimeTz(currentMeetingSlot());

  // Attendance history: newest meeting on the left, leads only (same roster
  // as above — history from before someone became a member stays in the DB
  // and in their performance card, just not in this expectation view).
  const historyColumns = recentMeetings.map((m) =>
    formatYmd(toYmd(m.scheduledAt)),
  );
  const statusByMeetingUser = new Map(
    recentMeetings.flatMap((m, i) =>
      m.attendances.map((a) => [`${i}:${a.userId}`, a.status] as const),
    ),
  );
  const historyRows = meetingRoster.map((u) => {
    const av = resolveAvatar(u.avatar, u.email ?? u.id);
    return {
      id: u.id,
      name: u.name ?? u.email ?? "—",
      emoji: av.emoji,
      bg: av.bg,
      cells: recentMeetings.map(
        (_, i) => statusByMeetingUser.get(`${i}:${u.id}`) ?? null,
      ),
    };
  });

  // How many leads are still stuck on the previous week (never closed it) —
  // members aren't expected to run the weekly cycle, so they don't count, and
  // nor does a mini department's head (notClosed is never set for them).
  const leadCount = rawUsers.filter((u) => isExpectedLead(u.memberships)).length;
  const notClosedCount = usersPreviousWeek.filter((u) => u.notClosed).length;

  // Assigned-goal tracking rows for the monitoring list.
  const assignedTaskRows = assignedTasks.map((t) => ({
    id: t.id,
    title: t.title,
    note: t.note,
    assigneeName: t.user.name ?? t.user.email ?? "—",
    scope: t.scope,
    scopeLabel: t.scope === "MONTHLY" ? "Monthly" : "Weekly",
    deadlineLabel: t.deadline ? formatYmd(toYmd(t.deadline)) : null,
    deadline: t.deadline ? toYmd(t.deadline) : null,
    done: t.completedAt != null,
    createdAtLabel: formatDateTimeTz(t.createdAt),
  }));

  const weekRange = fmtRange(weekStart, weekEnd);
  const monthRange = monthLabel(now);

  const subtitle =
    tab === "previous"
      ? "Last week's goals and who closed out their week."
      : tab === "month"
        ? `${monthRange} · monthly goals across everyone.`
        : tab === "perf"
          ? "Per-person performance by department — goals, meetings, reliability, money."
          : `${weekRange} · this week's submitted goals and progress across everyone.`;

  return (
    <div className="mx-auto w-full max-w-5xl flex-1 px-4 py-8">
      <header className="mb-8 flex items-start justify-between gap-4">
        <div>
          <div className="text-xs font-semibold uppercase tracking-widest text-brand">
            Admin
          </div>
          <h1 className="mt-1 text-2xl font-bold text-ink">Team overview</h1>
          <p className="mt-1 text-sm text-muted-fg">{subtitle}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {/* A plain link: the route answers with a PDF, not a page. */}
          <a
            href="/admin/goals-report"
            target="_blank"
            rel="noopener"
            title="Previous and new week goals for department leads, as a PDF"
            className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg border border-line bg-surface px-4 py-2 text-sm font-medium text-ink transition hover:border-brand/40 hover:bg-canvas hover:text-brand"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-4 w-4"
              aria-hidden="true"
            >
              <path d="M12 3v12" />
              <path d="m7 10 5 5 5-5" />
              <path d="M5 21h14" />
            </svg>
            Goals PDF
          </a>
          <Link
            href="/departments"
            className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg border border-line bg-surface px-4 py-2 text-sm font-medium text-ink transition hover:border-brand/40 hover:bg-canvas hover:text-brand"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-4 w-4"
              aria-hidden="true"
            >
              <path d="M3 21h18" />
              <path d="M5 21V7l7-4v18" />
              <path d="M19 21V11l-7-4" />
            </svg>
            Departments
          </Link>
          <Link
            href="/dashboard"
            className="group inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg border border-line bg-surface px-4 py-2 text-sm font-medium text-ink transition hover:border-brand/40 hover:bg-canvas hover:text-brand"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-4 w-4 transition-transform duration-200 ease-out group-hover:-translate-x-0.5"
              aria-hidden="true"
            >
              <path d="M11 5 4 12l7 7" />
              <path d="M4 12h16" />
            </svg>
            My dashboard
          </Link>
        </div>
      </header>

      <AdminTabs tab={tab} />

      {pendingRows.length > 0 && (
        <div className="mt-6">
          <PendingSignups signups={pendingRows} canRemove />
        </div>
      )}

      {tab === "current" && (
        <>
          <StatStrip
            stats={[
              { label: "Users", value: rawUsers.length },
              { label: "Active this week", value: statsOf(usersCurrentWeek).activeCount },
              { label: "Goals set", value: statsOf(usersCurrentWeek).totalGoals },
              {
                label: "Goals completed",
                value: statsOf(usersCurrentWeek).totalCompleted,
              },
              { label: "Avg completion", value: `${statsOf(usersCurrentWeek).avg}%` },
              { label: "Outstanding", value: formatMoney(finesTotal) },
            ]}
          />

          <section className="mt-8">
            <h2 className="mb-1 px-1 text-sm font-semibold text-ink">
              Monday meeting
            </h2>
            <p className="mb-3 px-1 text-xs text-muted-fg">
              {meetingLabel} · department leads only — mark who skipped. Skips
              are fined automatically ($40, then +$20 for each meeting missed
              in a row).
            </p>
            <AttendancePanel meetingLabel={meetingLabel} roster={roster} />
            <div className="mt-3">
              <AttendanceHistory columns={historyColumns} rows={historyRows} />
            </div>
          </section>

          <section className="mt-8">
            <h2 className="mb-3 px-1 text-sm font-semibold text-ink">
              People ({rawUsers.length})
            </h2>
            <AdminUserList
              users={usersCurrentWeek}
              currentUserId={session.user.id}
              variant="week"
            />
          </section>

          <section className="mt-8">
            <h2 className="mb-1 px-1 text-sm font-semibold text-ink">
              Assigned goals
            </h2>
            <p className="mb-3 px-1 text-xs text-muted-fg">
              Progress on everything assigned. To assign a new goal, use
              &ldquo;Assign a goal&rdquo; in your dashboard&rsquo;s right
              sidebar — weekly or monthly.
            </p>
            <AssignedTasksPanel tasks={assignedTaskRows} />
          </section>

          <section className="mt-10">
            <h2 className="mb-3 px-1 text-sm font-semibold text-ink">Logs</h2>
            <div className="flex flex-col gap-2">
              <CollapsibleSection title="Fines" count={recentPenalties.length}>
                <p className="mb-3 text-xs text-muted-fg">
                  Fines issued to people. Add one from a person&rsquo;s row above.
                </p>
                <RecentPenalties
                  penalties={recentPenalties.map((p) => ({
                    id: p.id,
                    label: PENALTY_LABEL[p.type],
                    amount: p.amount,
                    note: p.note,
                    who: p.user.name ?? p.user.email ?? "—",
                    dateLabel: formatDateTimeTz(p.createdAt),
                  }))}
                />
              </CollapsibleSection>

              <CollapsibleSection title="Bonuses" count={recentBonuses.length}>
                <p className="mb-3 text-xs text-muted-fg">
                  Bonuses awarded to people. Add one from a person&rsquo;s row
                  above.
                </p>
                <RecentBonuses
                  bonuses={recentBonuses.map((b) => ({
                    id: b.id,
                    amount: b.amount,
                    note: b.note,
                    who: b.user.name ?? b.user.email ?? "—",
                    dateLabel: formatDateTimeTz(b.createdAt),
                    locked: b.payrollSubmissionId !== null,
                  }))}
                />
              </CollapsibleSection>

              <CollapsibleSection
                title="Late submissions"
                count={lateWeeks.length}
              >
                <p className="mb-3 text-xs text-muted-fg">
                  Weeks closed and re-opened after the Sunday deadline (17:00
                  Tashkent, 12:00 before 2026-10-11).
                </p>
                {lateWeeks.length === 0 ? (
                  <p className="text-sm text-muted-fg">No late submissions. 🎉</p>
                ) : (
                  <ul className="flex flex-col gap-2">
                    {lateWeeks.map((w) => (
                      <li
                        key={w.id}
                        className="flex items-center gap-3 rounded-xl border border-line bg-surface p-4"
                      >
                        <span className="shrink-0 rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-red-600">
                          Late
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium text-ink">
                            {w.user.name ?? w.user.email ?? "—"}
                          </p>
                          <p className="truncate text-xs text-muted-fg">
                            Week {fmtRange(w.startDate, w.endDate)}
                          </p>
                        </div>
                        <span className="shrink-0 text-xs text-muted-fg">
                          started {formatDateTimeTz(w.createdAt)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </CollapsibleSection>

              <CollapsibleSection title="Feedback" count={feedback.length}>
                {feedback.length === 0 ? (
                  <p className="text-sm text-muted-fg">No feedback yet.</p>
                ) : (
                  <ul className="flex flex-col gap-2">
                    {feedback.map((f) => (
                      <li
                        key={f.id}
                        className="rounded-xl border border-line bg-surface p-4"
                      >
                        <p className="whitespace-pre-wrap text-sm text-ink">
                          {f.message}
                        </p>
                        <div className="mt-2 flex items-center gap-2 text-xs text-muted-fg">
                          <span>{f.userEmail ?? "anonymous"}</span>
                          <span>·</span>
                          <span>
                            {f.createdAt.toLocaleDateString(undefined, {
                              day: "numeric",
                              month: "short",
                              year: "numeric",
                            })}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </CollapsibleSection>
            </div>
          </section>
        </>
      )}

      {tab === "previous" && (
        <>
          <StatStrip
            stats={[
              { label: "Users", value: rawUsers.length },
              {
                label: "Leads who didn't close",
                value: `${notClosedCount}/${leadCount}`,
              },
              { label: "Goals set", value: statsOf(usersPreviousWeek).totalGoals },
              {
                label: "Goals completed",
                value: statsOf(usersPreviousWeek).totalCompleted,
              },
              { label: "Avg completion", value: `${statsOf(usersPreviousWeek).avg}%` },
            ]}
          />
          <section className="mt-8">
            <h2 className="mb-1 px-1 text-sm font-semibold text-ink">
              People ({rawUsers.length})
            </h2>
            <p className="mb-3 px-1 text-xs text-muted-fg">
              Last week&rsquo;s goals and how they landed. Anyone who never
              closed the week out is flagged &ldquo;Didn&rsquo;t close.&rdquo;
            </p>
            <AdminUserList
              users={usersPreviousWeek}
              currentUserId={session.user.id}
              variant="previous-week"
            />
          </section>
        </>
      )}

      {tab === "perf" && perf && (
        <PerformancePanel report={perf} />
      )}

      {tab === "month" && (
        <>
          <StatStrip
            stats={[
              { label: "Users", value: rawUsers.length },
              { label: "Active this month", value: statsOf(usersMonth).activeCount },
              { label: "Goals set", value: statsOf(usersMonth).totalGoals },
              { label: "Goals completed", value: statsOf(usersMonth).totalCompleted },
              { label: "Avg completion", value: `${statsOf(usersMonth).avg}%` },
            ]}
          />
          <section className="mt-8">
            <h2 className="mb-3 px-1 text-sm font-semibold text-ink">
              People ({rawUsers.length})
            </h2>
            <AdminUserList
              users={usersMonth}
              currentUserId={session.user.id}
              variant="month"
            />
          </section>
        </>
      )}
    </div>
  );
}

// The period's numbers as one quiet strip between hairlines — no tile boxes.
function StatStrip({
  stats,
}: {
  stats: { label: string; value: string | number }[];
}) {
  return (
    <section className="flex flex-wrap gap-x-10 gap-y-4 border-y border-line px-1 py-4">
      {stats.map((s) => (
        <div key={s.label}>
          <div className="text-xl font-semibold tabular-nums text-ink">
            {s.value}
          </div>
          <div className="mt-0.5 text-xs text-muted-fg">{s.label}</div>
        </div>
      ))}
    </section>
  );
}
