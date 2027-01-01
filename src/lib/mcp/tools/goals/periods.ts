import * as z from "zod";

import {
  reopenMonth,
  reopenWeek,
  startNewMonth,
  startNewWeek,
  submitMonth,
  submitWeek,
} from "@/app/dashboard/actions";
import { closingOf } from "@/lib/closePeriod";
import { toYmd } from "@/lib/dates";
import { MAX_COMPLETION_REASON } from "@/lib/goals";
import type { ToolContext } from "@/lib/mcp/context";
import {
  day,
  defineTool,
  done,
  fromThrowing,
  id,
  refused,
  type AnyTool,
  type ToolResult,
} from "@/lib/mcp/define";
import {
  currentPeriod,
  datesOf,
  deadlineTime,
  dueDay,
  GOAL_TITLE_MOST,
  goalOut,
  momentOf,
  periodWords,
  priority,
  scope,
  stampOf,
} from "@/lib/mcp/tools/goals/shared";
import type { Priority } from "@/lib/priority";

const onboarded = ({ facts }: ToolContext) => facts.onboarded();

const submitGoals = defineTool({
  name: "submit_goals",
  title: "Submit my goals",
  description:
    "Submits the signed-in person's goals for their current week or month: they are confirmed and locked, and reopen_goals opens them again. Only the first time counts as when they were submitted. For a department lead's week that time is judged against the Sunday deadline and decides the fine. It submits the week they are in: for next week's goals, start that week first. Months have no deadline.",
  group: "goals",
  keywords: "send weekly goals plan report",
  kind: "write",
  idempotent: true,
  input: z.object({ scope }).strict(),
  available: onboarded,
  run: async ({ user }, { scope }) => {
    const before = await currentPeriod(user.id, scope);
    const words = periodWords(before, scope);
    if (before.goalsLocked)
      return done(`The goals for ${words} are already submitted.`);
    return fromThrowing(scope === "month" ? submitMonth : submitWeek, {
      refusals: ["Add at least one goal before submitting."],
      worked: async () => {
        const { submittedAt } = await currentPeriod(user.id, scope);
        const at = submittedAt && momentOf(submittedAt);
        return done(
          before.submittedAt
            ? `Submitted the goals for ${words} again. The time stays the first one, ${at}.`
            : `Submitted the goals for ${words} at ${at}.`,
          { ...datesOf(before, scope), goals: before.goals.length },
        );
      },
    });
  },
});

const reopenGoals = defineTool({
  name: "reopen_goals",
  title: "Reopen submitted goals",
  description:
    "Opens the signed-in person's submitted goals for their current week or month again, so they can be edited. The time they were first submitted is kept, so it costs nothing, unless every goal is then deleted. Submit them again with submit_goals when done. Nobody is told.",
  group: "goals",
  kind: "write",
  idempotent: true,
  input: z.object({ scope }).strict(),
  available: onboarded,
  run: async ({ user }, { scope }) => {
    const before = await currentPeriod(user.id, scope);
    const words = periodWords(before, scope);
    if (!before.goalsLocked)
      return done(`The goals for ${words} are already open for editing.`);
    await (scope === "month" ? reopenMonth : reopenWeek)();
    return done(
      `The goals for ${words} are open for editing. Submit them again with submit_goals.`,
    );
  },
});

/* ------------------------------------------------------------------ *
 * Closing a period
 * ------------------------------------------------------------------ */

const reasons = z
  .array(
    z
      .object({
        goal_id: id("The goal, from preview_start_new_period."),
        reason: z
          .string()
          .trim()
          .min(1)
          .max(MAX_COMPLETION_REASON)
          .describe("Why it fell short, in the person's own words."),
      })
      .strict(),
  )
  .max(200)
  .default([])
  .describe(
    "One for every goal in goals_needing_a_reason. Ask the person: never make a reason up.",
  );

const REASON_MISSING = "A reason is required for every goal below 100%.";
const REFUSALS = [
  REASON_MISSING,
  "Invalid carry-over deadline",
  "Invalid week dates",
  "This week isn't over yet — you can close it and start the next one from Friday noon.",
  "Add at least one goal for the new month.",
  "A priority is required for the first goal.",
  "A deadline is required.",
];

/**
 * What both check first. The id is the one a person was shown: a call sent
 * twice, or after somebody closed the period in the browser, would otherwise
 * close the new one as well.
 */
function checked(
  period: { id: string },
  wanted: string,
  which: "week" | "month",
  short: readonly { id: string; title: string; percent: number }[],
  given: readonly { goal_id: string }[],
): ToolResult | null {
  if (period.id !== wanted)
    return refused(
      `That isn't the current ${which}. Look again with preview_start_new_period.`,
      `${which}_id`,
    );
  const has = new Set(given.map((one) => one.goal_id));
  const missing = short.filter((goal) => !has.has(goal.id));
  if (missing.length > 0)
    return refused(
      `${REASON_MISSING} Still missing: ${missing.map((goal) => `“${goal.title}” (${goal.percent}%, ${goal.id})`).join(", ")}.`,
      "reasons",
    );
  const asked = new Set(short.map((goal) => goal.id));
  const stray = given.find((one) => !asked.has(one.goal_id));
  if (stray)
    return refused(
      `${stray.goal_id} isn't a goal of this ${which} that needs a reason.`,
      "reasons",
    );
  return null;
}

const reasonsFor = (given: readonly { goal_id: string; reason: string }[]) =>
  given.map(({ goal_id, reason }) => ({ goalId: goal_id, reason }));

const startNewWeekTool = defineTool({
  name: "start_new_week",
  title: "Close the week and start the next",
  description:
    "Closes the signed-in person's current week for good and opens the next one. It can't be undone. Every goal below 100% needs a reason, and only goals listed in carry_over are copied, with their subtasks. Allowed from Friday noon. The new week's goals still have to be submitted. Look at preview_start_new_period first, and settle the reasons and the carry-over with the person.",
  group: "goals",
  keywords: "close finish week",
  kind: "destructive",
  input: z
    .object({
      week_id: id("The week to close: week_id from preview_start_new_period."),
      reasons,
      carry_over: z
        .array(
          z
            .object({
              goal_id: id("The goal, from preview_start_new_period."),
              deadline: day("The day it is due now.")
                .optional()
                .describe(
                  "The day it is due now, YYYY-MM-DD. Leave out for the new week's last day.",
                ),
            })
            .strict(),
        )
        .max(200)
        .describe(
          "The goals to copy into the new week. An empty list copies none; preview_start_new_period suggests the unfinished ones.",
        ),
      start_date: day("The new week's first day.")
        .optional()
        .describe(
          "The new week's first day, YYYY-MM-DD, only when it should be earlier than usual. Leave out for the Monday after the week being closed.",
        ),
    })
    .strict(),
  available: onboarded,
  run: async ({ user }, input) => {
    const week = await currentPeriod(user.id, "week");
    const closing = closingOf(
      week,
      { isMonth: false, email: user.email },
      new Date(),
    );
    const wrong = checked(
      week,
      input.week_id,
      "week",
      closing.incompleteGoals,
      input.reasons,
    );
    if (wrong) return wrong;
    if (!closing.canStartNextWeek)
      return refused(
        `This week isn't over yet. The next one can be started from ${momentOf(closing.nextWeekOpens)}.`,
      );

    const first = toYmd(closing.nextWeek.start);
    const last = toYmd(closing.nextWeek.end);
    const start = input.start_date ?? first;
    if (start > first)
      return refused(`It can't be later than ${first}.`, "start_date");
    // Nobody sees a calendar here, so this early a day is most likely a slip,
    // and the week can't be moved once it is open.
    const closes = toYmd(week.startDate);
    if (start < closes)
      return refused(
        `That is before the week being closed began (${closes}). Leave it out for ${first}. If it really is meant, the person picks it on the website.`,
        "start_date",
      );

    const wanted = new Map(
      input.carry_over.map((one) => [one.goal_id, one.deadline ?? last]),
    );
    const offered = closing.carryGoals.filter((goal) => wanted.has(goal.id));
    if (offered.length < wanted.size) {
      const known = new Set(closing.carryGoals.map((goal) => goal.id));
      const stray = [...wanted.keys()].find((one) => !known.has(one));
      return refused(
        `${stray} isn't a goal of this week that can be carried over.`,
        "carry_over",
      );
    }

    return fromThrowing(
      () =>
        startNewWeek(
          reasonsFor(input.reasons),
          { start, end: last },
          offered.map((goal) => ({
            goalId: goal.id,
            deadline: wanted.get(goal.id)!,
          })),
        ),
      {
        refusals: REFUSALS,
        worked: async () => {
          const next = await currentPeriod(user.id, "week");
          return done(
            `Closed ${periodWords(week, "week")} and started ${periodWords(next, "week")}, with ${next.goals.length} ${next.goals.length === 1 ? "goal" : "goals"} in it. It is not submitted yet: when its goals are set, use submit_goals.`,
            {
              week_id: next.id,
              ...datesOf(next, "week"),
              goals: next.goals.map(goalOut),
            },
          );
        },
      },
    );
  },
});

const startNewMonthTool = defineTool({
  name: "start_new_month",
  title: "Close the month and start the next",
  description:
    "Closes the signed-in person's current month for good and opens the calendar month after it, already submitted, with one first goal in it. It can't be undone. Every goal below 100% needs a reason. Nothing is carried over. The website does not stop anybody from closing a month early, so check dates_are_over in preview_start_new_period, and settle the reasons and the first goal with the person.",
  group: "goals",
  keywords: "close finish month",
  kind: "destructive",
  input: z
    .object({
      month_id: id(
        "The month to close: month_id from preview_start_new_period.",
      ),
      reasons,
      first_goal: z
        .object({
          title: z
            .string()
            .trim()
            .min(1)
            .max(GOAL_TITLE_MOST)
            .describe("What is to be done."),
          priority: priority.describe("How much it matters."),
          deadline: dueDay,
          deadline_time: deadlineTime.optional(),
        })
        .strict()
        .describe("The new month can't start empty."),
    })
    .strict(),
  available: onboarded,
  run: async ({ user }, { month_id, reasons, first_goal }) => {
    const month = await currentPeriod(user.id, "month");
    const { incompleteGoals } = closingOf(
      month,
      { isMonth: true, email: user.email },
      new Date(),
    );
    const wrong = checked(month, month_id, "month", incompleteGoals, reasons);
    if (wrong) return wrong;
    const early = month.endDate.getTime() > Date.now();
    return fromThrowing(
      () =>
        startNewMonth(reasonsFor(reasons), {
          title: first_goal.title,
          priority: first_goal.priority.toUpperCase() as Priority,
          deadline: stampOf(first_goal.deadline, first_goal.deadline_time),
        }),
      {
        refusals: REFUSALS,
        worked: async () => {
          const next = await currentPeriod(user.id, "month");
          return done(
            `Closed ${periodWords(month, "month")}${early ? `, before it ended on ${toYmd(month.endDate)},` : ""} and started ${periodWords(next, "month")}, already submitted. To add more goals to it, use reopen_goals with scope month.`,
            {
              month_id: next.id,
              ...datesOf(next, "month"),
              goals: next.goals.map(goalOut),
            },
          );
        },
      },
    );
  },
});

export const periods: AnyTool[] = [
  submitGoals,
  reopenGoals,
  startNewWeekTool,
  startNewMonthTool,
];
