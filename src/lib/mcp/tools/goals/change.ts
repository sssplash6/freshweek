import * as z from "zod";

import {
  addGoal,
  addSubtask,
  deleteGoal,
  deleteSubtask,
  renameGoal,
  renameSubtask,
  setGoalCompleted,
  setGoalDeadline,
  setGoalPercent,
  setGoalPriority,
  shareGoal,
  shareSubtask,
  toggleSubtask,
} from "@/app/dashboard/actions";
import { toStamp } from "@/lib/dates";
import { displayName } from "@/lib/goalViews";
import {
  defineTool,
  done,
  fromActionState,
  fromThrowing,
  id,
  NOT_FOUND,
  refused,
  type AnyTool,
  type ToolResult,
} from "@/lib/mcp/define";
import { whatChanged, withLines } from "@/lib/mcp/tools/changes";
import {
  currentPeriod,
  deadlineTime,
  dueDay,
  dueWords,
  GOAL_TITLE_MOST,
  goalId,
  goalInReach,
  goalOut,
  listOf,
  LOCKED,
  lockedWords,
  periodWords,
  priority,
  scope,
  stampOf,
  subtaskId,
  subtaskInReach,
  toldWords,
} from "@/lib/mcp/tools/goals/shared";
import { alone } from "@/lib/mcp/turns";
import type { ToolContext } from "@/lib/mcp/context";
import { MAX_GOAL_TITLE } from "@/lib/goals";
import type { Priority } from "@/lib/priority";
import { prisma } from "@/lib/prisma";
import { goalPercent, isGoalComplete } from "@/lib/progress";

const onboarded = ({ facts }: ToolContext) => facts.onboarded();
const goalRefusals = ["Goal not found", LOCKED];
const subtaskRefusals = ["Subtask not found", LOCKED];
const upper = (value: "low" | "medium" | "high") =>
  value.toUpperCase() as Priority;

const title = (what: string, most: number) =>
  z.string().trim().min(1).max(most).describe(what);

/** The goal as it is after a change, for the answer. */
async function goalNow(userId: string, goal_id: string) {
  const found = await goalInReach(userId, goal_id);
  return found ? goalOut(found.goal) : undefined;
}

const addGoalTool = defineTool({
  name: "add_goal",
  title: "Add a goal",
  description:
    "Adds a goal to the signed-in person's own current week or month. A title, a priority and a deadline are all required. It is refused while the goals are submitted: use reopen_goals first. Nobody is told. To give somebody else a goal, use delegate_goal afterwards.",
  group: "goals",
  kind: "write",
  input: z
    .object({
      scope,
      title: title("What is to be done.", GOAL_TITLE_MOST),
      priority: priority.describe("How much it matters."),
      deadline: dueDay,
      deadline_time: deadlineTime.optional(),
    })
    .strict(),
  available: onboarded,
  run: async ({ user }, input) => {
    const before = await currentPeriod(user.id, input.scope);
    if (before.goalsLocked)
      return refused(lockedWords(input.scope === "month"));
    const result = await addGoal({
      title: input.title,
      priority: upper(input.priority),
      deadline: stampOf(input.deadline, input.deadline_time),
      scope: input.scope,
    });
    return fromActionState(result, async () => {
      const after = await currentPeriod(user.id, input.scope);
      const had = new Set(before.goals.map((goal) => goal.id));
      const goal = after.goals.findLast(
        (one) => !had.has(one.id) && one.title === input.title,
      );
      return done(
        `Added “${input.title}” to ${periodWords(after, input.scope)}. The goals are not submitted until submit_goals.`,
        goal && goalOut(goal),
      );
    });
  },
});

const updateGoal = defineTool({
  name: "update_goal",
  title: "Edit a goal",
  description:
    "Changes the title, priority or deadline of one of the signed-in person's own goals. What is left out stays as it is. If they delegated the goal, a new title or deadline changes the other people's copies too and each is notified; a priority is theirs alone. Refused while the goals are submitted: use reopen_goals first. For progress use set_goal_progress or complete_goal.",
  group: "goals",
  kind: "write",
  // What is already so is left alone, so asking twice tells nobody twice.
  idempotent: true,
  input: z
    .object({
      goal_id: goalId,
      title: title("The new title.", MAX_GOAL_TITLE).optional(),
      priority: priority
        .nullable()
        .optional()
        .describe("How much it matters. null takes the priority off."),
      deadline: dueDay
        .nullable()
        .optional()
        .describe(
          "The day it is due, YYYY-MM-DD. A time already set is kept. null takes the deadline off.",
        ),
      deadline_time: deadlineTime
        .optional()
        .describe(
          "The time of day it is due, HH:MM, 24-hour. 23:59 for any time that day.",
        ),
    })
    .strict(),
  available: onboarded,
  run: async ({ user }, { goal_id, ...input }) => {
    const found = await goalInReach(user.id, goal_id);
    if (!found) return refused(NOT_FOUND, "goal_id");
    if (found.locked) return refused(lockedWords(found.month));
    const { goal } = found;

    const now = goal.deadline && toStamp(goal.deadline);
    let deadline: string | null | undefined;
    if (input.deadline === null) {
      if (input.deadline_time)
        return refused("There can't be a time without a day.", "deadline_time");
      deadline = null;
    } else if (input.deadline || input.deadline_time) {
      const ymd = input.deadline ?? now?.slice(0, 10);
      if (!ymd)
        return refused(
          "This goal has no deadline yet: give the day as well.",
          "deadline",
        );
      deadline = stampOf(ymd, input.deadline_time ?? now?.slice(11));
    }

    const changes: {
      what: string;
      reaches: boolean;
      run: () => Promise<void>;
    }[] = [];
    const newTitle = input.title;
    if (newTitle !== undefined && newTitle !== goal.title)
      changes.push({
        what: "title",
        reaches: true,
        run: () => renameGoal(goal_id, newTitle),
      });
    if (deadline !== undefined && deadline !== now)
      changes.push({
        what: "deadline",
        reaches: true,
        run: () => setGoalDeadline(goal_id, deadline),
      });
    const newPriority = input.priority && upper(input.priority);
    if (newPriority !== undefined && newPriority !== goal.priority)
      changes.push({
        what: "priority",
        reaches: false,
        run: () => setGoalPriority(goal_id, newPriority),
      });
    if (changes.length === 0)
      return done("Nothing to change: it is like that already.", goalOut(goal));

    const saved: string[] = [];
    const result = await fromThrowing(
      async () => {
        for (const change of changes) {
          await change.run();
          saved.push(change.what);
        }
      },
      {
        refusals: goalRefusals,
        worked: async () => {
          const now = await goalNow(user.id, goal_id);
          return withLines(
            done(
              `Changed the ${changes.map((one) => one.what).join(" and the ")} of “${goal.title}”.${
                changes.some((one) => one.reaches)
                  ? toldWords(goal.sharesOut, ", and their copies changed too")
                  : ""
              }`,
              now,
            ),
            now
              ? whatChanged([
                  ["Title", goal.title, now.title],
                  [
                    "Deadline",
                    dueWords(goal.deadline && toStamp(goal.deadline)),
                    dueWords(
                      now.deadline && stampOf(now.deadline, now.deadline_time),
                    ),
                  ],
                  [
                    "Priority",
                    goal.priority?.toLowerCase() ?? null,
                    now.priority,
                  ],
                ])
              : [],
          );
        },
      },
    );
    if (!result.isError || saved.length === 0) return result;
    // Each is saved by itself, so the goals can be submitted in between.
    const why = result.content.map((part) =>
      part.type === "text" ? part.text : "",
    );
    const reached = changes.some(
      (one) => one.reaches && saved.includes(one.what),
    );
    return done(
      `Changed the ${saved.join(" and the ")}.${
        reached
          ? toldWords(goal.sharesOut, ", and their copies changed too")
          : ""
      } The rest was not changed: ${why.join(" ")}`,
      await goalNow(user.id, goal_id),
    );
  },
});

const setGoalProgress = defineTool({
  name: "set_goal_progress",
  title: "Set a goal's percent",
  description:
    "Sets how far along one of the signed-in person's own goals is, 0 to 100 percent, in place of what its subtasks add up to. Ticking a subtask afterwards goes back to the subtasks. It does not mark the goal complete: use complete_goal for that. Works while the goals are submitted. Nobody is told.",
  group: "goals",
  keywords: "percent done",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      goal_id: goalId,
      percent: z
        .number()
        .int()
        .min(0)
        .max(100)
        .describe("Percent done, 0 to 100, a whole number."),
    })
    .strict(),
  available: onboarded,
  run: async ({ user }, { goal_id, percent }) => {
    const found = await goalInReach(user.id, goal_id);
    if (!found) return refused(NOT_FOUND, "goal_id");
    return fromThrowing(() => setGoalPercent(goal_id, percent), {
      refusals: goalRefusals,
      worked: async () =>
        done(
          `“${found.goal.title}” is at ${percent}%. It was at ${goalPercent(found.goal)}%.`,
          await goalNow(user.id, goal_id),
        ),
    });
  },
});

const completeGoal = defineTool({
  name: "complete_goal",
  title: "Complete or reopen a goal",
  description:
    "Marks one of the signed-in person's own goals complete, with how much of it was really done, or marks it not complete again. Below 100 percent it still counts as complete, and closing the week or month will ask why. Finishing every subtask does not complete a goal by itself. Works while the goals are submitted. Nobody is told.",
  group: "goals",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      goal_id: goalId,
      complete: z
        .boolean()
        .default(true)
        .describe("false marks it not complete again, and keeps its percent."),
      percent: z
        .number()
        .int()
        .min(0)
        .max(100)
        .optional()
        .describe(
          "How much of it was done, 0 to 100. Leave out for 100. Only with complete true.",
        ),
    })
    .strict(),
  available: onboarded,
  run: async ({ user }, { goal_id, complete, percent }) => {
    const found = await goalInReach(user.id, goal_id);
    if (!found) return refused(NOT_FOUND, "goal_id");
    if (!complete && percent !== undefined)
      return refused(
        "The percent goes with completing a goal. To change it otherwise use set_goal_progress.",
        "percent",
      );
    const { goal } = found;
    const rate = percent ?? 100;
    if (
      isGoalComplete(goal) === complete &&
      (!complete || goalPercent(goal) === rate)
    )
      return done(
        complete
          ? `“${goal.title}” is already complete at ${rate}%.`
          : `“${goal.title}” isn't marked complete.`,
        goalOut(goal),
      );
    return fromThrowing(() => setGoalCompleted(goal_id, complete, rate), {
      refusals: goalRefusals,
      worked: async () => {
        const now = await goalNow(user.id, goal_id);
        return done(
          complete
            ? `“${goal.title}” is complete at ${rate}%.`
            : `“${goal.title}” is open again, still at ${now?.percent ?? 0}%.`,
          now,
        );
      },
    });
  },
});

const deleteGoalTool = defineTool({
  name: "delete_goal",
  title: "Delete a goal",
  description:
    "Deletes one of the signed-in person's own goals and its subtasks. It can't be undone. Copies already delegated to others stay with them, and nobody is told. If it is the last goal of the current week or month, the record that those goals were submitted goes with it, and a department lead who does not submit again can be fined. Refused while the goals are submitted: use reopen_goals first.",
  group: "goals",
  kind: "destructive",
  input: z.object({ goal_id: goalId }).strict(),
  available: onboarded,
  run: async ({ user }, { goal_id }) => {
    const found = await goalInReach(user.id, goal_id);
    if (!found) return refused(NOT_FOUND, "goal_id");
    if (found.locked) return refused(lockedWords(found.month));
    const { goal, month } = found;
    // Asked before, since afterwards nothing says it had been submitted.
    const period =
      month || goal.week?.isCurrent
        ? await currentPeriod(user.id, month ? "month" : "week")
        : null;
    const undone =
      period?.submittedAt != null &&
      period.goals.every((one) => one.id === goal_id);
    return fromThrowing(() => deleteGoal(goal_id), {
      refusals: goalRefusals,
      worked: `Deleted “${goal.title}”.${
        undone
          ? ` That was the last goal, so this ${month ? "month" : "week"} no longer counts as submitted. Add a goal and use submit_goals.`
          : ""
      }`,
    });
  },
});

const addSubtaskTool = defineTool({
  name: "add_subtask",
  title: "Add a subtask",
  description:
    "Adds a subtask to one of the signed-in person's own goals. Unless the goal's percent was typed in by hand, it is the share of subtasks done, so a new one lowers it. Copies of the goal already delegated do not get it. Refused while the goals are submitted: use reopen_goals first. Nobody is told.",
  group: "goals",
  kind: "write",
  input: z
    .object({
      goal_id: goalId,
      title: title("What is to be done.", MAX_GOAL_TITLE),
    })
    .strict(),
  available: onboarded,
  run: async ({ user }, { goal_id, title }) => {
    const found = await goalInReach(user.id, goal_id);
    if (!found) return refused(NOT_FOUND, "goal_id");
    if (found.locked) return refused(lockedWords(found.month));
    return fromThrowing(() => addSubtask(goal_id, title), {
      refusals: goalRefusals,
      worked: async () =>
        done(
          `Added “${title}” under “${found.goal.title}”.`,
          await goalNow(user.id, goal_id),
        ),
    });
  },
});

/** The four that change one subtask: found, open for it, then the action. */
async function onSubtask(
  { user }: ToolContext,
  subtask_id: string,
  { evenIfLocked = false }: { evenIfLocked?: boolean },
  work: (
    found: NonNullable<Awaited<ReturnType<typeof subtaskInReach>>>,
  ) => Promise<ToolResult>,
): Promise<ToolResult> {
  const found = await subtaskInReach(user.id, subtask_id);
  if (!found) return refused(NOT_FOUND, "subtask_id");
  if (found.locked && !evenIfLocked) return refused(lockedWords(found.month));
  return work(found);
}

const renameSubtaskTool = defineTool({
  name: "rename_subtask",
  title: "Rename a subtask",
  description:
    "Changes the title of a subtask in one of the signed-in person's own goals. If they delegated that subtask, the other people's copies change too and each is notified. Refused while the goals are submitted: use reopen_goals first.",
  group: "goals",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      subtask_id: subtaskId,
      title: title("The new title.", MAX_GOAL_TITLE),
    })
    .strict(),
  available: onboarded,
  run: (ctx, { subtask_id, title }) =>
    onSubtask(ctx, subtask_id, {}, async ({ subtask }) =>
      subtask.title === title
        ? done("Nothing to change: it is called that already.")
        : fromThrowing(() => renameSubtask(subtask_id, title), {
            refusals: subtaskRefusals,
            worked: `Renamed “${subtask.title}” to “${title}”.${toldWords(subtask.sharesOut, ", and their copies changed too")}`,
          }),
    ),
});

const setSubtaskDone = defineTool({
  name: "set_subtask_done",
  title: "Tick a subtask",
  description:
    "Ticks a subtask of the signed-in person's own goals as done, or unticks it. The goal's percent goes back to the share of subtasks done, even if a percent had been typed in by hand. It does not complete the goal: use complete_goal for that. Works while the goals are submitted. Nobody is told.",
  group: "goals",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      subtask_id: subtaskId,
      done: z.boolean().default(true).describe("false unticks it."),
    })
    .strict(),
  available: onboarded,
  run: (ctx, { subtask_id, done: isDone }) =>
    onSubtask(ctx, subtask_id, { evenIfLocked: true }, async (found) => {
      const { subtask, goal } = found;
      // Even ticking it to what it is would throw away a percent typed by hand.
      if (subtask.isDone === isDone)
        return done(
          `“${subtask.title}” is already ${isDone ? "done" : "not done"}.`,
          goalOut(goal),
        );
      return fromThrowing(() => toggleSubtask(subtask_id, isDone), {
        refusals: subtaskRefusals,
        worked: async () => {
          const now = await goalNow(ctx.user.id, goal.id);
          return done(
            `“${subtask.title}” is ${isDone ? "done" : "not done"}. “${goal.title}” is at ${now?.percent ?? 0}%.`,
            now,
          );
        },
      });
    }),
});

const deleteSubtaskTool = defineTool({
  name: "delete_subtask",
  title: "Delete a subtask",
  description:
    "Deletes a subtask from one of the signed-in person's own goals. It can't be undone. A copy already delegated stays with the other person, and nobody is told. Refused while the goals are submitted: use reopen_goals first.",
  group: "goals",
  kind: "destructive",
  input: z.object({ subtask_id: subtaskId }).strict(),
  available: onboarded,
  run: (ctx, { subtask_id }) =>
    onSubtask(ctx, subtask_id, {}, async ({ subtask, goal }) =>
      fromThrowing(() => deleteSubtask(subtask_id), {
        refusals: subtaskRefusals,
        worked: async () =>
          done(
            `Deleted “${subtask.title}” from “${goal.title}”.`,
            await goalNow(ctx.user.id, goal.id),
          ),
      }),
    ),
});

const recipient = id(
  "Who gets it, from list_people. Anybody on the team but the signed-in person.",
);

/** Somebody the website's own list offers, or null. A sign-up still waiting is not on it. */
const teammate = (me: string, user_id: string) =>
  prisma.user.findFirst({
    where: { id: user_id, approvedAt: { not: null }, NOT: { id: me } },
    select: { name: true, email: true },
  });

const NO_TEAMMATE =
  "There's nobody with that id you can delegate to. list_people shows who there is.";

const delegateGoal = defineTool({
  name: "delegate_goal",
  title: "Delegate a goal",
  description:
    "Gives a teammate a copy of one of the signed-in person's own goals, with its priority, deadline and subtasks, and notifies them. It lands in the teammate's own current week or month, even if they have submitted theirs. The original stays; later changes to its title or deadline reach the copy. It can't be taken back. Works while the goals are submitted.",
  group: "goals",
  // It lands on somebody else's list, and nothing here takes it off again.
  kind: "destructive",
  // Each goal goes to each person once: the action skips a second time.
  idempotent: true,
  input: z.object({ goal_id: goalId, user_id: recipient }).strict(),
  available: onboarded,
  run: async ({ user }, { goal_id, user_id }) => {
    const found = await goalInReach(user.id, goal_id);
    if (!found) return refused(NOT_FOUND, "goal_id");
    const to = await teammate(user.id, user_id);
    if (!to) return refused(NO_TEAMMATE, "user_id");
    const { goal } = found;
    if (goal.sharesOut.some((one) => one.toUserId === user_id))
      return done(
        `${displayName(to)} already has “${goal.title}”. Nothing was sent again.`,
      );
    return alone(user.id, listOf(user_id), async () =>
      fromActionState(
        await shareGoal(goal_id, user_id),
        `Delegated “${goal.title}” to ${displayName(to)}, who was notified. It is in their current ${found.month ? "month" : "week"}.`,
      ),
    );
  },
});

const delegateSubtask = defineTool({
  name: "delegate_subtask",
  title: "Delegate a subtask",
  description:
    "Gives a teammate a copy of one subtask of the signed-in person's own goals, and notifies them. It lands in the teammate's own current week or month, under a goal of the same title, which is made if they have none. The original stays; a later rename reaches the copy. It can't be taken back. Works while the goals are submitted.",
  group: "goals",
  kind: "destructive",
  idempotent: true,
  input: z.object({ subtask_id: subtaskId, user_id: recipient }).strict(),
  available: onboarded,
  run: (ctx, { subtask_id, user_id }) =>
    onSubtask(ctx, subtask_id, { evenIfLocked: true }, async (found) => {
      const to = await teammate(ctx.user.id, user_id);
      if (!to) return refused(NO_TEAMMATE, "user_id");
      const { subtask, goal } = found;
      if (subtask.sharesOut.some((one) => one.toUserId === user_id))
        return done(
          `${displayName(to)} already has “${subtask.title}”. Nothing was sent again.`,
        );
      return alone(ctx.user.id, listOf(user_id), async () =>
        fromActionState(
          await shareSubtask(subtask_id, user_id),
          `Delegated “${subtask.title}” to ${displayName(to)}, who was notified. It is in their current ${found.month ? "month" : "week"}, under “${goal.title}”.`,
        ),
      );
    }),
});

export const change: AnyTool[] = [
  addGoalTool,
  updateGoal,
  setGoalProgress,
  completeGoal,
  deleteGoalTool,
  addSubtaskTool,
  renameSubtaskTool,
  setSubtaskDone,
  deleteSubtaskTool,
  delegateGoal,
  delegateSubtask,
];
