import * as z from "zod";

import { END_OF_DAY, formatDateTimeTz, toYmd } from "@/lib/dates";
import { displayName, toGoalView } from "@/lib/goalViews";
import { day, id } from "@/lib/mcp/define";
import { getOrCreateCurrentMonth, monthLabel } from "@/lib/months";
import { prisma } from "@/lib/prisma";
import { goalPercent } from "@/lib/progress";
import {
  getOrCreateCurrentWeek,
  weekInclude,
  type WeekGoal,
} from "@/lib/weeks";

/* What the goal tools share: which goals are within reach, and how one is written out. */

/** The site's own limit where a goal is typed. The server takes a longer one. */
export const GOAL_TITLE_MOST = 200;

export const scope = z
  .enum(["week", "month"])
  .default("week")
  .describe("week for the weekly goals, month for the monthly ones.");
export type Scope = z.output<typeof scope>;

export const goalId = id("The goal, from get_current_goals.");
export const subtaskId = id("The subtask, from get_current_goals.");

export const priority = z.enum(["low", "medium", "high"]);

export const clock = (what: string) =>
  z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Write the time as HH:MM, 24-hour.")
    .describe(what);

/** A deadline is a day and, for those who care, a time of it. */
export const deadlineTime = clock(
  "The time of day it is due, HH:MM, 24-hour. Leave out when any time that day will do.",
);
export const dueDay = day("The day it is due.");
export const stampOf = (ymd: string, hm: string | undefined) =>
  `${ymd}T${hm ?? END_OF_DAY}`;

/** What an action throws when the period is locked. Asked beforehand too, for an answer that says how to open it. */
export const LOCKED = "Goals are locked. Click Edit to make changes.";
export const lockedWords = (month: boolean) =>
  `These goals are submitted, so they are locked. Open them with reopen_goals (scope ${month ? "month" : "week"}), make the change, then submit them again with submit_goals. The time they were first submitted is kept.`;

/**
 * One of this person's goals that the website lets them touch: in the current
 * week or month, or in the week before this one, which its archive keeps open.
 * The actions would also take a goal from any older period, where nobody could
 * reach it by hand, so to a tool those are not there.
 */
export async function goalInReach(userId: string, goal_id: string) {
  const last = await prisma.week.findFirst({
    where: { userId, isCurrent: false },
    orderBy: { startDate: "desc" },
    select: { id: true },
  });
  const goal = await prisma.goal.findFirst({
    where: {
      id: goal_id,
      OR: [
        { week: { userId, isCurrent: true } },
        { month: { userId, isCurrent: true } },
        ...(last ? [{ weekId: last.id }] : []),
      ],
    },
    include: {
      ...weekInclude.goals.include,
      week: { select: { isCurrent: true, goalsLocked: true } },
      month: { select: { goalsLocked: true } },
    },
  });
  if (!goal) return null;
  return {
    goal,
    month: goal.monthId !== null,
    // The week before stays open whether or not it was submitted.
    locked:
      goal.month?.goalsLocked ??
      (goal.week!.isCurrent && goal.week!.goalsLocked),
  };
}

/** The subtask and the goal it is in, by the same rule. */
export async function subtaskInReach(userId: string, subtask_id: string) {
  const row = await prisma.subtask.findUnique({
    where: { id: subtask_id },
    select: { goalId: true },
  });
  const found = row && (await goalInReach(userId, row.goalId));
  const subtask = found?.goal.subtasks.find((one) => one.id === subtask_id);
  return found && subtask ? { ...found, subtask } : null;
}

export const currentPeriod = (userId: string, of: Scope) =>
  of === "month"
    ? getOrCreateCurrentMonth(userId)
    : getOrCreateCurrentWeek(userId);

export const datesOf = (
  period: { startDate: Date; endDate: Date },
  of: Scope,
) => ({
  starts: toYmd(period.startDate),
  ends: toYmd(period.endDate),
  ...(of === "month" ? { month: monthLabel(period.startDate) } : {}),
});

/** The site writes its hours without saying whose they are. To an app that is anybody's guess. */
export const momentOf = (at: Date) => `${formatDateTimeTz(at)}, Tashkent time`;

/** "the week of 2026-12-21", "December 2026" */
export const periodWords = (period: { startDate: Date }, of: Scope) =>
  of === "month"
    ? monthLabel(period.startDate)
    : `the week of ${toYmd(period.startDate)}`;

/** A deadline as it was typed. No time chosen is stored as the end of the day, and says nothing here. */
export function deadlineOf(stamp: string | null): {
  deadline: string | null;
  deadline_time?: string;
} {
  if (stamp === null) return { deadline: null };
  const hm = stamp.slice(11);
  return {
    deadline: stamp.slice(0, 10),
    ...(hm === END_OF_DAY ? {} : { deadline_time: hm }),
  };
}

/** The same in words, for what an answer says it was. */
export function dueWords(stamp: string | null): string | null {
  const { deadline, deadline_time } = deadlineOf(stamp);
  return [deadline, deadline_time].filter(Boolean).join(" ") || null;
}

/** Held while a goal or a subtask lands on somebody's list, so that two arrive one after the other. */
export const listOf = (personId: string) => `goals:${personId}`;

/** One goal, written out from what its card shows. */
export function goalOut(goal: WeekGoal) {
  const view = toGoalView(goal);
  return {
    goal_id: view.id,
    title: view.title,
    percent: goalPercent(goal),
    completed: view.completed,
    priority: view.priority?.toLowerCase() ?? null,
    ...deadlineOf(view.deadline),
    ...(view.receivedFrom ? { from: view.receivedFrom } : {}),
    ...(view.sharedTo.length > 0 ? { delegated_to: view.sharedTo } : {}),
    subtasks: view.subtasks.map((one) => ({
      subtask_id: one.id,
      title: one.title,
      done: one.isDone,
      ...(one.receivedFrom ? { from: one.receivedFrom } : {}),
      ...(one.sharedTo.length > 0 ? { delegated_to: one.sharedTo } : {}),
    })),
  };
}

/** " Ann, Bob were told.", for a change that reaches the copies of what was handed out. */
export function toldWords(
  shares: readonly { toUser: { name: string | null; email: string | null } }[],
  what = "",
): string {
  if (shares.length === 0) return "";
  const names = shares.map(({ toUser }) => displayName(toUser));
  return ` ${names.join(", ")} ${names.length === 1 ? "was" : "were"} told${what}.`;
}
