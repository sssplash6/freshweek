import * as z from "zod";

import { closingOf } from "@/lib/closePeriod";
import { toYmd } from "@/lib/dates";
import { archivedPeriodView, filedAssignedTasks } from "@/lib/goalViews";
import { weekSubmissionDeadline } from "@/lib/lateness";
import {
  data,
  defineTool,
  pageOf,
  paging,
  type AnyTool,
} from "@/lib/mcp/define";
import {
  currentPeriod,
  datesOf,
  goalOut,
  momentOf,
  scope,
} from "@/lib/mcp/tools/goals/shared";
import { getArchivedMonths, monthLabel, nextMonthBounds } from "@/lib/months";
import { prisma } from "@/lib/prisma";
import { weekPercent } from "@/lib/progress";
import { submissionOffsetHours } from "@/lib/submissionClock";
import { isSubmissionExempt } from "@/lib/submissionExempt";
import { getArchivedWeeks, getEditableArchivedWeek } from "@/lib/weeks";

const getCurrentGoals = defineTool({
  name: "get_current_goals",
  title: "Get my goals",
  description:
    "The signed-in person's own goals for their current week or month, with subtasks and the ids other tools take. from is who delegated one to them. While locked is true the goals are submitted: only progress can change until reopen_goals. The current week is the last one they started, which can be behind the calendar or ahead of it. If they have none, looking opens an empty one, as the dashboard does.",
  group: "goals",
  kind: "read",
  input: z.object({ scope }).strict(),
  available: ({ facts }) => facts.onboarded(),
  run: async ({ user }, { scope }) => {
    const period = await currentPeriod(user.id, scope);
    const over = period.endDate.getTime() < Date.now();
    return data(
      {
        [`${scope}_id`]: period.id,
        ...datesOf(period, scope),
        percent: weekPercent(period.goals),
        locked: period.goalsLocked,
        first_submitted: period.submittedAt
          ? momentOf(period.submittedAt)
          : null,
        dates_are_over: over,
        goals: period.goals.map(goalOut),
      },
      over
        ? `This ${scope} has ended by the calendar and is still open here. preview_start_new_period shows what closing it takes.`
        : undefined,
    );
  },
});

const listArchivedPeriods = defineTool({
  name: "list_archived_periods",
  title: "List my past weeks or months",
  description:
    "The signed-in person's own closed weeks or months, newest first: each goal's percent, why it fell short, its subtasks, and the tasks assigned to them that they finished in that time. The newest closed week still has editable true: the goal tools work on it. Older ones, and all closed months, can only be read. For more, ask again with offset set to next_offset.",
  group: "goals",
  kind: "read",
  input: z.object({ scope, ...paging(20, 4) }).strict(),
  available: ({ facts }) => facts.onboarded(),
  run: async ({ user }, { scope, limit, offset }) => {
    const isMonth = scope === "month";
    const [periods, editable, tasks] = await Promise.all([
      isMonth ? getArchivedMonths(user.id) : getArchivedWeeks(user.id),
      isMonth ? null : getEditableArchivedWeek(user.id),
      prisma.assignedTask.findMany({
        where: {
          userId: user.id,
          scope: isMonth ? "MONTHLY" : "WEEKLY",
          completedAt: { not: null },
        },
        orderBy: { createdAt: "desc" },
        select: { id: true, title: true, deadline: true, completedAt: true },
      }),
    ]);
    const filed = filedAssignedTasks(tasks, periods);
    const { items, ...page } = pageOf(periods, { limit, offset });
    return data({
      periods: items.map((period) => {
        const open = editable?.id === period.id;
        const view = archivedPeriodView(period);
        const reasons = new Map(
          view.goals.map((goal) => [goal.id, goal.incompleteReason]),
        );
        return {
          [`${scope}_id`]: period.id,
          ...datesOf(period, scope),
          percent: view.percent,
          editable: open,
          goals: open
            ? editable.goals.map((goal) => ({
                ...goalOut(goal),
                reason_below_100: reasons.get(goal.id) ?? null,
              }))
            : view.goals.map((goal) => ({
                title: goal.title,
                percent: goal.percent,
                completed: goal.completed,
                reason_below_100: goal.incompleteReason,
                subtasks: goal.subtasks.map(({ title, isDone }) => ({
                  title,
                  done: isDone,
                })),
              })),
          finished_assigned_tasks: (filed.get(period.id) ?? []).map((task) => ({
            title: task.title,
            deadline: task.deadline ? toYmd(task.deadline) : null,
          })),
        };
      }),
      ...page,
    });
  },
});

const previewStartNewPeriod = defineTool({
  name: "preview_start_new_period",
  title: "Preview closing the week or month",
  description:
    "What closing the current week or month and starting the next one would take, without doing it: which goals are below 100% and need a reason, which could be carried over, the new dates, and for a week whether it can be started yet (from Friday noon) and when its goals are due. Show this to the person before start_new_week or start_new_month, which can't be undone. If they have no week or month yet, looking opens an empty one.",
  group: "goals",
  kind: "read",
  input: z.object({ scope }).strict(),
  available: ({ facts }) => facts.onboarded(),
  run: async ({ user, facts }, { scope }) => {
    const isMonth = scope === "month";
    const now = new Date();
    const period = await currentPeriod(user.id, scope);
    const closing = closingOf(period, { isMonth, email: user.email }, now);
    const short = closing.incompleteGoals.map(({ id, title, percent }) => ({
      goal_id: id,
      title,
      percent,
    }));
    const common = {
      [`${scope}_id`]: period.id,
      closing: {
        ...datesOf(period, scope),
        percent: weekPercent(period.goals),
      },
      dates_are_over: period.endDate.getTime() < now.getTime(),
      goals_needing_a_reason: short,
    };
    if (isMonth) {
      return data({
        ...common,
        opening: monthLabel(nextMonthBounds(period.endDate).start),
        needs_a_first_goal: true,
      });
    }

    // Handed on whole, with who sent it, so nobody is asked about it.
    const offered = new Set(closing.carryGoals.map((goal) => goal.id));
    const owesDeadline =
      (await facts.leadsWithPowers()).size > 0 &&
      !isSubmissionExempt(user.email);
    return data({
      ...common,
      can_start_now: closing.canStartNextWeek,
      opens: momentOf(closing.nextWeekOpens),
      opening: {
        starts: toYmd(closing.nextWeek.start),
        ends: toYmd(closing.nextWeek.end),
      },
      goals_that_could_be_carried_over: closing.carryGoals.map((goal) => ({
        goal_id: goal.id,
        title: goal.title,
        percent: goal.percent,
        suggested: !goal.done,
      })),
      goals_that_move_by_themselves: period.goals
        .filter((goal) => !offered.has(goal.id))
        .map((goal) => ({ goal_id: goal.id, title: goal.title })),
      new_goals_due: owesDeadline
        ? momentOf(
            weekSubmissionDeadline(
              closing.nextWeek.start,
              submissionOffsetHours(user.email),
            ),
          )
        : null,
    });
  },
});

export const look: AnyTool[] = [
  getCurrentGoals,
  listArchivedPeriods,
  previewStartNewPeriod,
];
