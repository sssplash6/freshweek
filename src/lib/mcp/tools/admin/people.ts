import type { AdminTeamRow, PeriodGoal } from "@/lib/adminPanel";
import {
  adminAssignedTasks,
  lastCycleWeek,
  thisCycleWeek,
} from "@/lib/adminPanel";
import { toStamp, toYmd } from "@/lib/dates";
import type { SubmissionCycle } from "@/lib/lateness";
import { nameOf } from "@/lib/mcp/tools/departments/lookup";
import { monthLabel } from "@/lib/months";
import { PENALTY_LABEL } from "@/lib/penalties";
import { goalPercent, isGoalComplete, weekPercent } from "@/lib/progress";
import { departmentLine, isExpectedLead } from "@/lib/team";

/** One person as the admin panel shows them, on each of its three tabs. */

export const PERIODS = ["current_week", "previous_week", "month"] as const;
export type Period = (typeof PERIODS)[number];

type Task = Awaited<ReturnType<typeof adminAssignedTasks>>[number];

const days = (week: { startDate: Date; endDate: Date }) => ({
  from: toYmd(week.startDate),
  to: toYmd(week.endDate),
});

/** What of theirs belongs to the period, and what the tab flags about it. */
function periodOf(u: AdminTeamRow, period: Period, cycle: SubmissionCycle) {
  if (period === "month") {
    const month = u.months[0];
    return {
      period: month ? monthLabel(month.startDate) : null,
      submittedAt: month?.submittedAt ?? null,
      goals: month?.goals ?? [],
      flags: {},
    };
  }
  if (period === "previous_week") {
    const { week, late, notClosed } = lastCycleWeek(u, cycle);
    return {
      period: week && days(week),
      submittedAt: week?.submittedAt ?? null,
      goals: week?.goals ?? [],
      flags: { late, did_not_close: notClosed },
    };
  }
  const { week, late, ahead, behind } = thisCycleWeek(u, cycle);
  return {
    period: week && days(week),
    submittedAt: week?.submittedAt ?? null,
    goals: week?.goals ?? [],
    flags: {
      late,
      already_on_later_week: ahead && days(ahead),
      stuck_on_earlier_week: behind && days(behind),
    },
  };
}

export function personRow(
  u: AdminTeamRow,
  period: Period,
  cycle: SubmissionCycle,
) {
  const { goals, submittedAt, flags, ...shown } = periodOf(u, period, cycle);
  return {
    person_id: u.id,
    name: nameOf(u),
    email: u.email,
    department: departmentLine(u.memberships),
    owes_weekly_submission: isExpectedLead(u.memberships),
    ...shown,
    submitted_at: submittedAt,
    ...flags,
    goals_set: goals.length,
    goals_done: goals.filter(isGoalComplete).length,
    percent_done: weekPercent(goals),
    fines_owed_usd: u.penalties.reduce(
      (sum, p) => sum + (p.amount - p.paidAmount),
      0,
    ),
    bonuses_total_usd: u.bonuses.reduce((sum, b) => sum + b.amount, 0),
  };
}

export type PersonRow = ReturnType<typeof personRow>;

/** For `periodStats`, which the page hands its own rows. */
export const counted = (row: PersonRow) => ({
  goalCount: row.goals_set,
  completedCount: row.goals_done,
  percent: row.percent_done,
});

const goalRow = (g: PeriodGoal) => ({
  title: g.title,
  percent_done: goalPercent(g),
  done: isGoalComplete(g),
  deadline: g.deadline && toStamp(g.deadline),
  why_not_done: g.incompleteReason,
  subtasks: g.subtasks.map((s) => ({ title: s.title, done: s.isDone })),
});

/** What opening a person's row on the page unfolds. */
export function personDetails(
  u: AdminTeamRow,
  period: Period,
  cycle: SubmissionCycle,
  tasks: Task[],
) {
  return {
    goals: periodOf(u, period, cycle).goals.map(goalRow),
    assigned_tasks: tasks
      .filter((t) => t.userId === u.id)
      .map((t) => ({
        id: t.id,
        title: t.title,
        note: t.note,
        deadline: t.deadline && toYmd(t.deadline),
        done: t.completedAt !== null,
      })),
    open_fines: u.penalties.map((p) => ({
      id: p.id,
      kind: PENALTY_LABEL[p.type],
      owed_usd: p.amount - p.paidAmount,
      amount_usd: p.amount,
      paid_usd: p.paidAmount,
      note: p.note,
      at: p.createdAt,
    })),
    bonuses: u.bonuses.map((b) => ({
      id: b.id,
      amount_usd: b.amount,
      note: b.note,
      at: b.createdAt,
      paid_out: b.payrollSubmissionId !== null,
    })),
  };
}
