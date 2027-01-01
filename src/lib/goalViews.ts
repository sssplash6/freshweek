// Server-only: a person's goals as the dashboard shows them, for its page and
// for the MCP connector (lib/mcp/tools/goals.ts), so both say the same of them.

import type { GoalView } from "@/app/dashboard/_components/GoalCard";
import { toStamp, toYmd } from "@/lib/dates";
import { goalPercent, isGoalComplete, weekPercent } from "@/lib/progress";
import type { getArchivedWeeks, WeekGoal } from "@/lib/weeks";

export function displayName(u: {
  name: string | null;
  email: string | null;
}): string {
  return u.name ?? u.email ?? "Someone";
}

/** A goal in a serializable shape. Shared by the current period and the editable archived week (same include payload). */
export const toGoalView = (goal: WeekGoal): GoalView => ({
  id: goal.id,
  title: goal.title,
  completed: isGoalComplete(goal),
  deadline: goal.deadline ? toStamp(goal.deadline) : null,
  priority: goal.priority ?? null,
  manualPercent: goal.manualPercent,
  sharedTo: goal.sharesOut.map((sh) => displayName(sh.toUser)),
  receivedFrom: goal.shareIn ? displayName(goal.shareIn.fromUser) : null,
  subtasks: goal.subtasks.map((s) => ({
    id: s.id,
    title: s.title,
    isDone: s.isDone,
    sharedTo: s.sharesOut.map((sh) => displayName(sh.toUser)),
    receivedFrom: s.shareIn ? displayName(s.shareIn.fromUser) : null,
  })),
});

/** The three lists the dashboard sorts a period's goals into. */
export function goalSections(all: readonly GoalView[]): {
  inboxGoals: GoalView[];
  sharedGoals: GoalView[];
  myGoals: GoalView[];
} {
  // Completed goals sink to the bottom automatically. Sorting is stable, so
  // position order is preserved within the open and completed groups. This is
  // display-only — the stored `position` is untouched, so reopening a goal
  // returns it to its original spot.
  const goals = [...all].sort(
    (a, b) => Number(a.completed) - Number(b.completed),
  );

  // Goals delegated to this user by a teammate move into the Inbox section
  // instead of the main list — but they're still real goals in the period, so
  // they keep counting toward the week/month percent.
  const inboxGoals = goals.filter((g) => g.receivedFrom);
  const ownGoals = goals.filter((g) => !g.receivedFrom);

  // Sharing a single subtask auto-creates (or reuses) a same-titled goal on
  // the recipient's list (see shareSubtask), which otherwise blends in with
  // goals they wrote themselves. Anything carrying a teammate's subtask gets
  // its own "Shared goals" section below the main list; goals that are wholly
  // the user's stay up top.
  const hasSharedIn = (g: GoalView) => g.subtasks.some((s) => s.receivedFrom);
  return {
    inboxGoals,
    sharedGoals: ownGoals.filter(hasSharedIn),
    myGoals: ownGoals.filter((g) => !hasSharedIn(g)),
  };
}

type ArchivedPeriod = Pick<
  Awaited<ReturnType<typeof getArchivedWeeks>>[number],
  "id" | "startDate" | "endDate" | "goals"
>;

/** What a closed week or month shows of itself: its score, and each goal's. */
export const archivedPeriodView = (p: ArchivedPeriod) => ({
  id: p.id,
  percent: weekPercent(p.goals),
  goals: p.goals.map((g) => ({
    id: g.id,
    title: g.title,
    percent: goalPercent(g),
    completed: isGoalComplete(g),
    incompleteReason: g.incompleteReason,
    subtasks: g.subtasks.map((s) => ({
      id: s.id,
      title: s.title,
      isDone: s.isDone,
    })),
  })),
});

/**
 * Which finished assigned tasks belong to which archived period, by its id.
 *
 * A finished assigned task belongs to the period its deadline falls in (or,
 * with no deadline, the period it was ticked off in). Once that period is
 * archived the task is filed there instead of sitting in the Inbox for ever.
 * Compared as calendar days, so a UTC-midnight deadline can't fall outside a
 * period whose bounds were stored in a different timezone. Unfinished tasks are
 * never filed, however old — outstanding work has to stay in front of people.
 */
export function filedAssignedTasks<
  T extends { deadline: Date | null; completedAt: Date | null },
>(
  tasks: readonly T[],
  periods: readonly { id: string; startDate: Date; endDate: Date }[],
): Map<string, T[]> {
  const archive = new Map<string, T[]>();
  for (const p of periods) {
    const from = toYmd(p.startDate);
    const to = toYmd(p.endDate);
    const filed = tasks.filter((t) => {
      if (t.completedAt == null) return false;
      const day = toYmd(t.deadline ?? t.completedAt);
      return day >= from && day <= to;
    });
    if (filed.length > 0) archive.set(p.id, filed);
  }
  return archive;
}
