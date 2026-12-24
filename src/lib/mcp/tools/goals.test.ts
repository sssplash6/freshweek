import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NOT_FOUND } from "@/lib/mcp/define";
import { forgetHits } from "@/lib/mcp/limits";
import { goals as tools } from "@/lib/mcp/tools/goals";
import { getWeekBounds, nextWeekBounds } from "@/lib/weeks";
import { prisma } from "@/lib/prisma";
import type { Prisma, User } from "@/generated/prisma/client";
import { aPerson, anEmail, callTool, wordsOf } from "@/test/mcp";

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
beforeEach(() => {
  forgetHits();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** A Wednesday: the next week can't be started yet. */
const WEDNESDAY = new Date("2026-12-23T08:00:00Z");
/** The Saturday after it: it can. */
const SATURDAY = new Date("2026-12-26T08:00:00Z");
const at = (now: Date) => vi.useFakeTimers({ toFake: ["Date"], now });

type GoalData = Omit<
  Prisma.GoalUncheckedCreateWithoutWeekInput,
  "position" | "weekId" | "monthId"
>;
const within = (goals: GoalData[]) => ({
  create: goals.map((goal, n) => ({ ...goal, position: n + 1 })),
});
const include = {
  goals: {
    orderBy: { position: "asc" as const },
    include: { subtasks: { orderBy: { position: "asc" as const } } },
  },
};

const aWeek = (
  user: User,
  goals: GoalData[],
  more: Partial<Prisma.WeekUncheckedCreateInput> = {},
) => {
  const { start, end } = getWeekBounds(WEDNESDAY);
  return prisma.week.create({
    data: {
      userId: user.id,
      startDate: start,
      endDate: end,
      isCurrent: true,
      ...more,
      goals: within(goals),
    },
    include,
  });
};
const closedWeek = (user: User, monday: string, goals: GoalData[]) => {
  const { start, end } = getWeekBounds(new Date(monday));
  return aWeek(user, goals, {
    startDate: start,
    endDate: end,
    isCurrent: false,
    goalsLocked: true,
    submittedAt: start,
  });
};
const aMonth = (
  user: User,
  goals: GoalData[],
  more: Partial<Prisma.MonthUncheckedCreateInput> = {},
) =>
  prisma.month.create({
    data: {
      userId: user.id,
      startDate: new Date("2026-12-01T00:00:00Z"),
      endDate: new Date("2026-12-31T23:59:59.999Z"),
      isCurrent: true,
      ...more,
      goals: within(goals),
    },
    include,
  });

const goalNow = (id: string) =>
  prisma.goal.findUniqueOrThrow({ where: { id }, include: { subtasks: true } });
const told = (user: User) =>
  prisma.notification.count({ where: { userId: user.id } });

describe("looking", () => {
  it("shows one's own goals with their ids, and opens the week on the first look", async () => {
    at(WEDNESDAY);
    const m = await aPerson();
    const empty = await callTool(m, "get_current_goals");
    expect(empty.structuredContent).toMatchObject({
      starts: "2026-12-21",
      ends: "2026-12-27",
      percent: 0,
      locked: false,
      first_submitted: null,
      goals: [],
    });
    expect(await prisma.week.count({ where: { userId: m.id } })).toBe(1);

    const week = await prisma.week.findFirstOrThrow();
    await prisma.goal.create({
      data: {
        weekId: week.id,
        title: "Write it",
        position: 1,
        priority: "HIGH",
        deadline: new Date("2026-12-25T14:30:00Z"),
        subtasks: {
          create: [
            { title: "One", position: 1, isDone: true },
            { title: "Two", position: 2 },
          ],
        },
      },
    });
    expect(
      (await callTool(m, "get_current_goals")).structuredContent,
    ).toMatchObject({
      week_id: week.id,
      percent: 50,
      goals: [
        {
          title: "Write it",
          percent: 50,
          completed: false,
          priority: "high",
          deadline: "2026-12-25",
          deadline_time: "14:30",
          subtasks: [
            { title: "One", done: true },
            { title: "Two", done: false },
          ],
        },
      ],
    });
    expect(
      (await callTool(m, "get_current_goals", { scope: "month" }))
        .structuredContent,
    ).toMatchObject({ month: "December 2026", goals: [] });
  });

  it("says so when the week has ended by the calendar and is still open", async () => {
    at(new Date("2026-12-29T08:00:00Z"));
    const m = await aPerson();
    await aWeek(m, [{ title: "Old" }]);
    const result = await callTool(m, "get_current_goals");
    expect(result.structuredContent).toMatchObject({ dates_are_over: true });
    expect(wordsOf(result)).toContain("preview_start_new_period");
  });

  it("lists closed weeks, the newest still editable, with the tasks finished in them", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    await closedWeek(m, "2026-12-07", [
      { title: "Older", incompleteReason: "Ran out of time" },
    ]);
    const last = await closedWeek(m, "2026-12-14", [
      { title: "Newer", completedAt: new Date(), manualPercent: 70 },
    ]);
    await closedWeek(other, "2026-12-14", [{ title: "Somebody else's" }]);
    await prisma.assignedTask.create({
      data: {
        userId: m.id,
        title: "Handed in",
        deadline: new Date("2026-12-16T00:00:00Z"),
        completedAt: new Date(),
      },
    });
    const result = await callTool(m, "list_archived_periods", { limit: 1 });
    expect(result.structuredContent).toMatchObject({
      periods: [
        {
          week_id: last.id,
          percent: 70,
          editable: true,
          goals: [{ goal_id: last.goals[0].id, title: "Newer", percent: 70 }],
          finished_assigned_tasks: [
            { title: "Handed in", deadline: "2026-12-16" },
          ],
        },
      ],
      total: 2,
      next_offset: 1,
    });
    const next = (
      await callTool(m, "list_archived_periods", { limit: 1, offset: 1 })
    ).structuredContent!;
    expect(next).toMatchObject({
      periods: [
        {
          editable: false,
          goals: [{ title: "Older", reason_below_100: "Ran out of time" }],
        },
      ],
      next_offset: null,
    });
    expect(JSON.stringify([result, next])).not.toContain("Somebody else");
  });

  it("previews closing: what needs a reason, what moves by itself, and when", async () => {
    at(WEDNESDAY);
    const m = await aPerson({ role: "LEAD" });
    await aWeek(m, [
      { title: "Half", manualPercent: 50 },
      { title: "Whole", manualPercent: 100 },
    ]);
    const early = (await callTool(m, "preview_start_new_period"))
      .structuredContent!;
    expect(early).toMatchObject({
      can_start_now: false,
      goals_needing_a_reason: [{ title: "Half", percent: 50 }],
      goals_that_could_be_carried_over: [
        { title: "Half", suggested: true },
        { title: "Whole", suggested: false },
      ],
      opening: { starts: "2026-12-28", ends: "2027-01-03" },
    });
    expect(early.new_goals_due).toBe("Sun, Dec 27, 05:00 PM, Tashkent time");

    // Handed over on the Saturday, so meant for the week to come.
    at(SATURDAY);
    const boss = await aPerson({ name: "Boss" });
    const theirs = await aWeek(boss, [{ title: "For next week" }]);
    await callTool(boss, "delegate_goal", {
      goal_id: theirs.goals[0].id,
      user_id: m.id,
    });
    const late = (await callTool(m, "preview_start_new_period"))
      .structuredContent!;
    expect(late).toMatchObject({
      can_start_now: true,
      goals_needing_a_reason: [{ title: "Half" }],
      goals_that_move_by_themselves: [{ title: "For next week" }],
    });

    const member = await aPerson();
    expect(
      (await callTool(member, "preview_start_new_period")).structuredContent,
    ).toMatchObject({ new_goals_due: null });
    expect(
      (await callTool(m, "preview_start_new_period", { scope: "month" }))
        .structuredContent,
    ).toMatchObject({ opening: "January 2027", needs_a_first_goal: true });
  });
});

describe("whose goals", () => {
  it("answers the same for somebody else's, an old one and one that isn't there", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    const friend = await aPerson();
    const theirs = await aWeek(other, [
      { title: "Theirs", subtasks: { create: { title: "T", position: 1 } } },
    ]);
    const old = await closedWeek(m, "2026-12-07", [
      { title: "Old", subtasks: { create: { title: "O", position: 1 } } },
    ]);
    await closedWeek(m, "2026-12-14", [{ title: "Last week's" }]);
    const oldMonth = await aMonth(m, [{ title: "Last month's" }], {
      isCurrent: false,
    });

    const onGoal: [string, object][] = [
      ["update_goal", { title: "Mine now" }],
      ["set_goal_progress", { percent: 5 }],
      ["complete_goal", {}],
      ["delete_goal", {}],
      ["add_subtask", { title: "New" }],
      ["delegate_goal", { user_id: friend.id }],
    ];
    const onSubtask: [string, object][] = [
      ["rename_subtask", { title: "Mine now" }],
      ["set_subtask_done", {}],
      ["delete_subtask", {}],
      ["delegate_subtask", { user_id: friend.id }],
    ];
    for (const [tool, args] of onGoal)
      for (const goal_id of [
        theirs.goals[0].id,
        old.goals[0].id,
        oldMonth.goals[0].id,
        "nothing",
      ]) {
        forgetHits();
        const result = await callTool(m, tool, { goal_id, ...args });
        expect([tool, result.isError, wordsOf(result)]).toEqual([
          tool,
          true,
          `goal_id: ${NOT_FOUND}`,
        ]);
      }
    for (const [tool, args] of onSubtask)
      for (const subtask_id of [
        theirs.goals[0].subtasks[0].id,
        old.goals[0].subtasks[0].id,
        "nothing",
      ]) {
        forgetHits();
        const result = await callTool(m, tool, { subtask_id, ...args });
        expect([tool, result.isError, wordsOf(result)]).toEqual([
          tool,
          true,
          `subtask_id: ${NOT_FOUND}`,
        ]);
      }
    expect(await goalNow(theirs.goals[0].id)).toMatchObject({
      title: "Theirs",
      manualPercent: null,
      completedAt: null,
      subtasks: [{ title: "T", isDone: false }],
    });
    expect(await told(friend)).toBe(0);
  });

  it("is for people who are set up, and changes need the write permission", async () => {
    const halfway = await prisma.user.create({
      data: { email: anEmail(), name: "Halfway", approvedAt: new Date() },
    });
    for (const tool of tools)
      expect([tool.name, (await callTool(halfway, tool.name)).isError]).toEqual(
        [tool.name, true],
      );
    expect(await prisma.week.count()).toBe(0);

    const m = await aPerson();
    const week = await aWeek(m, [{ title: "Mine" }]);
    const result = await callTool(
      m,
      "set_goal_progress",
      { goal_id: week.goals[0].id, percent: 10 },
      { write: false },
    );
    expect(result.isError).toBe(true);
    expect((await goalNow(week.goals[0].id)).manualPercent).toBeNull();
  });
});

describe("changing goals", () => {
  it("adds one to the week or the month, due at the end of the day unless a time is given", async () => {
    at(WEDNESDAY);
    const m = await aPerson();
    const added = await callTool(m, "add_goal", {
      title: "Ship it",
      priority: "high",
      deadline: "2026-12-26",
    });
    const { goal_id } = added.structuredContent as { goal_id: string };
    expect(await goalNow(goal_id)).toMatchObject({
      title: "Ship it",
      priority: "HIGH",
      deadline: new Date("2026-12-26T23:59:00Z"),
    });
    const monthly = await callTool(m, "add_goal", {
      scope: "month",
      title: "Bigger",
      priority: "low",
      deadline: "2026-12-30",
      deadline_time: "09:15",
    });
    expect(monthly.structuredContent).toMatchObject({
      deadline: "2026-12-30",
      deadline_time: "09:15",
    });
    expect(
      (
        await goalNow(
          (monthly.structuredContent as { goal_id: string }).goal_id,
        )
      ).monthId,
    ).not.toBeNull();
    // A day that isn't one would otherwise become 3 March.
    expect(
      (
        await callTool(m, "add_goal", {
          title: "Never",
          priority: "low",
          deadline: "2027-02-31",
        })
      ).isError,
    ).toBe(true);
  });

  it("lands once for each of two people who delegate to a third at once", async () => {
    const givers = [await aPerson({ name: "Ann" }), await aPerson()];
    const friend = await aPerson({ name: "Friend" });
    const args = await Promise.all(
      givers.map(async (one) => {
        const week = await aWeek(one, [
          {
            title: "Same goal",
            subtasks: { create: { title: `By ${one.id}`, position: 1 } },
          },
        ]);
        return { subtask_id: week.goals[0].subtasks[0].id, user_id: friend.id };
      }),
    );
    const both = await Promise.all(
      givers.map((one, i) => callTool(one, "delegate_subtask", args[i])),
    );
    for (const one of both) expect(wordsOf(one)).toContain("Delegated");
    // Under the one goal of that title, as when they do it one after the other.
    const theirs = await prisma.goal.findMany({
      where: { week: { userId: friend.id } },
      include: { subtasks: true },
    });
    expect(theirs).toHaveLength(1);
    expect(theirs[0].subtasks).toHaveLength(2);
  });

  it("changes only what is given, and tells the people it was delegated to only when theirs changes", async () => {
    const [m, friend] = [await aPerson(), await aPerson({ name: "Friend" })];
    const week = await aWeek(m, [
      {
        title: "Plan",
        priority: "LOW",
        deadline: new Date("2026-12-25T14:30:00Z"),
        manualPercent: 40,
      },
    ]);
    const goal_id = week.goals[0].id;
    await callTool(m, "delegate_goal", { goal_id, user_id: friend.id });
    expect(await told(friend)).toBe(1);
    const copy = async () =>
      (await prisma.goalShare.findFirstOrThrow({ include: { copyGoal: true } }))
        .copyGoal;

    await callTool(m, "update_goal", { goal_id, priority: "high" });
    expect(await told(friend)).toBe(1);
    expect((await copy()).priority).toBe("LOW");

    const same = await callTool(m, "update_goal", {
      goal_id,
      title: "Plan",
      priority: "high",
      deadline: "2026-12-25",
      deadline_time: "14:30",
    });
    expect(wordsOf(same)).toContain("Nothing to change");
    expect(await told(friend)).toBe(1);

    const moved = await callTool(m, "update_goal", {
      goal_id,
      deadline: "2026-12-27",
    });
    expect(wordsOf(moved)).toContain("Friend was told");
    expect(wordsOf(moved)).toContain(
      "Deadline: “2026-12-25 14:30” before, “2026-12-27 14:30” now.",
    );
    expect(await goalNow(goal_id)).toMatchObject({
      title: "Plan",
      priority: "HIGH",
      deadline: new Date("2026-12-27T14:30:00Z"),
      manualPercent: 40,
    });
    expect((await copy()).deadline).toEqual(new Date("2026-12-27T14:30:00Z"));
    expect(await told(friend)).toBe(2);

    await callTool(m, "update_goal", {
      goal_id,
      title: "The plan",
      priority: null,
      deadline: null,
    });
    expect(await goalNow(goal_id)).toMatchObject({
      title: "The plan",
      priority: null,
      deadline: null,
    });
    expect(await copy()).toMatchObject({ title: "The plan", priority: "LOW" });
    expect(
      (await callTool(m, "update_goal", { goal_id, deadline_time: "10:00" }))
        .isError,
    ).toBe(true);
  });

  it("says what was changed when the goals are submitted half way", async () => {
    const m = await aPerson();
    const { goals } = await aWeek(m, [{ title: "Plan" }]);
    const goal_id = goals[0].id;
    // Somebody submits the week right after the title is saved.
    await prisma.$executeRaw`CREATE FUNCTION lock_after_title() RETURNS trigger AS $$ BEGIN UPDATE "Week" SET "goalsLocked" = true WHERE id = NEW."weekId"; RETURN NEW; END $$ LANGUAGE plpgsql`;
    await prisma.$executeRaw`CREATE TRIGGER lock_after_title AFTER UPDATE OF title ON "Goal" FOR EACH ROW EXECUTE FUNCTION lock_after_title()`;
    try {
      const result = await callTool(m, "update_goal", {
        goal_id,
        title: "The plan",
        priority: "high",
      });
      expect(await goalNow(goal_id)).toMatchObject({
        title: "The plan",
        priority: null,
      });
      expect(result.isError).toBeFalsy();
      expect(wordsOf(result)).toMatch(
        /Changed the title\. The rest was not changed: /,
      );
    } finally {
      await prisma.$executeRaw`DROP TRIGGER lock_after_title ON "Goal"`;
      await prisma.$executeRaw`DROP FUNCTION lock_after_title`;
    }
  });

  it("sets progress, completes at a rate and opens again keeping it", async () => {
    const m = await aPerson();
    const week = await aWeek(m, [{ title: "Call" }]);
    const goal_id = week.goals[0].id;
    await callTool(m, "set_goal_progress", { goal_id, percent: 30 });
    expect(await goalNow(goal_id)).toMatchObject({
      manualPercent: 30,
      completedAt: null,
    });
    await callTool(m, "complete_goal", { goal_id, percent: 70 });
    const first = await goalNow(goal_id);
    expect(first.manualPercent).toBe(70);
    expect(first.completedAt).not.toBeNull();
    expect(
      wordsOf(await callTool(m, "complete_goal", { goal_id, percent: 70 })),
    ).toContain("already complete");
    expect((await goalNow(goal_id)).completedAt).toEqual(first.completedAt);
    await callTool(m, "complete_goal", { goal_id, complete: false });
    expect(await goalNow(goal_id)).toMatchObject({
      manualPercent: 70,
      completedAt: null,
    });
    await callTool(m, "complete_goal", { goal_id });
    expect((await goalNow(goal_id)).manualPercent).toBe(100);
  });

  it("handles subtasks: add, rename, tick, delete", async () => {
    const m = await aPerson();
    const week = await aWeek(m, [{ title: "Trip", manualPercent: 80 }]);
    const goal_id = week.goals[0].id;
    const added = await callTool(m, "add_subtask", { goal_id, title: "Pack" });
    const { subtasks } = added.structuredContent as {
      subtasks: { subtask_id: string }[];
    };
    const { subtask_id } = subtasks[0];

    // Left as it is, so the percent typed by hand is too.
    await callTool(m, "set_subtask_done", { subtask_id, done: false });
    expect((await goalNow(goal_id)).manualPercent).toBe(80);
    const ticked = await callTool(m, "set_subtask_done", { subtask_id });
    expect(wordsOf(ticked)).toContain("at 100%");
    expect(await goalNow(goal_id)).toMatchObject({
      manualPercent: null,
      completedAt: null,
      subtasks: [{ isDone: true }],
    });

    await callTool(m, "rename_subtask", { subtask_id, title: "Pack bags" });
    expect((await goalNow(goal_id)).subtasks[0].title).toBe("Pack bags");
    await callTool(m, "delete_subtask", { subtask_id });
    expect((await goalNow(goal_id)).subtasks).toEqual([]);
  });

  it("keeps submitted goals as written, and still takes progress", async () => {
    const [m, friend] = [await aPerson(), await aPerson()];
    const week = await aWeek(
      m,
      [{ title: "Set", subtasks: { create: { title: "S", position: 1 } } }],
      { goalsLocked: true, submittedAt: new Date() },
    );
    const goal_id = week.goals[0].id;
    const subtask_id = week.goals[0].subtasks[0].id;
    for (const [tool, args] of [
      ["add_goal", { title: "X", priority: "low", deadline: "2026-12-26" }],
      ["update_goal", { goal_id, title: "X" }],
      ["delete_goal", { goal_id }],
      ["add_subtask", { goal_id, title: "X" }],
      ["rename_subtask", { subtask_id, title: "X" }],
      ["delete_subtask", { subtask_id }],
    ] as const) {
      const result = await callTool(m, tool, args);
      expect([tool, result.isError]).toEqual([tool, true]);
      expect(wordsOf(result)).toContain("reopen_goals (scope week)");
    }
    for (const [tool, args] of [
      ["set_goal_progress", { goal_id, percent: 5 }],
      ["set_subtask_done", { subtask_id }],
      ["complete_goal", { goal_id }],
      ["delegate_goal", { goal_id, user_id: friend.id }],
    ] as const)
      expect([tool, (await callTool(m, tool, args)).isError]).toEqual([
        tool,
        undefined,
      ]);
    expect((await goalNow(goal_id)).title).toBe("Set");
  });

  it("keeps last week open for changes, submitted or not", async () => {
    const m = await aPerson();
    const last = await closedWeek(m, "2026-12-14", [{ title: "Last" }]);
    await aWeek(m, []);
    const result = await callTool(m, "update_goal", {
      goal_id: last.goals[0].id,
      title: "Last, put right",
    });
    expect(result.isError).toBeUndefined();
    expect((await goalNow(last.goals[0].id)).title).toBe("Last, put right");
  });

  it("deletes a goal, and says when the week stops counting as submitted", async () => {
    const m = await aPerson();
    const week = await aWeek(m, [{ title: "A" }, { title: "B" }], {
      submittedAt: new Date(),
    });
    const [a, b] = week.goals;
    expect(wordsOf(await callTool(m, "delete_goal", { goal_id: a.id }))).toBe(
      "Deleted “A”.",
    );
    expect(
      wordsOf(await callTool(m, "delete_goal", { goal_id: b.id })),
    ).toContain("no longer counts as submitted");
    expect(
      (await prisma.week.findUniqueOrThrow({ where: { id: week.id } }))
        .submittedAt,
    ).toBeNull();
  });
});

describe("delegating", () => {
  it("hands over a goal or a subtask once, and tells the person", async () => {
    const m = await aPerson({ name: "Giver" });
    const friend = await aPerson({ name: "Friend" });
    const week = await aWeek(m, [
      {
        title: "Event",
        priority: "HIGH",
        subtasks: { create: { title: "Book a room", position: 1 } },
      },
      {
        title: "Talk",
        subtasks: { create: { title: "Slides", position: 1, isDone: true } },
      },
    ]);
    const [event, talk] = week.goals;
    const first = await callTool(m, "delegate_goal", {
      goal_id: event.id,
      user_id: friend.id,
    });
    expect(wordsOf(first)).toContain("Friend, who was notified");
    expect(
      wordsOf(
        await callTool(m, "delegate_goal", {
          goal_id: event.id,
          user_id: friend.id,
        }),
      ),
    ).toContain("already has");
    await callTool(m, "delegate_subtask", {
      subtask_id: talk.subtasks[0].id,
      user_id: friend.id,
    });
    expect(await told(friend)).toBe(2);
    expect(
      (await callTool(friend, "get_current_goals")).structuredContent,
    ).toMatchObject({
      goals: [
        {
          title: "Event",
          priority: "high",
          from: "Giver",
          subtasks: [{ title: "Book a room", done: false }],
        },
        {
          title: "Talk",
          priority: null,
          subtasks: [{ title: "Slides", done: false, from: "Giver" }],
        },
      ],
    });
    expect(
      (await callTool(m, "get_current_goals")).structuredContent,
    ).toMatchObject({
      goals: [
        { delegated_to: ["Friend"] },
        { subtasks: [{ delegated_to: ["Friend"] }] },
      ],
    });

    const renamed = await callTool(m, "rename_subtask", {
      subtask_id: talk.subtasks[0].id,
      title: "All the slides",
    });
    expect(wordsOf(renamed)).toContain("Friend was told");
    expect(await told(friend)).toBe(3);
  });

  it("leaves the copy with whoever got it when the original is deleted", async () => {
    const [m, friend] = [await aPerson(), await aPerson()];
    const week = await aWeek(m, [
      { title: "G", subtasks: { create: { title: "S", position: 1 } } },
    ]);
    const goal_id = week.goals[0].id;
    await callTool(m, "delegate_goal", { goal_id, user_id: friend.id });
    await callTool(m, "delete_goal", { goal_id });
    expect(
      (await callTool(friend, "get_current_goals")).structuredContent,
    ).toMatchObject({ goals: [{ title: "G", subtasks: [{ title: "S" }] }] });
    expect(await told(friend)).toBe(1);
  });

  it("refuses oneself, a sign-up still waiting and nobody in the same words", async () => {
    const m = await aPerson();
    const waiting = await prisma.user.create({
      data: { email: anEmail(), name: "Waiting" },
    });
    const week = await aWeek(m, [
      { title: "G", subtasks: { create: { title: "S", position: 1 } } },
    ]);
    const answers = new Set<string>();
    for (const user_id of [m.id, waiting.id, "nobody"]) {
      for (const result of [
        await callTool(m, "delegate_goal", {
          goal_id: week.goals[0].id,
          user_id,
        }),
        await callTool(m, "delegate_subtask", {
          subtask_id: week.goals[0].subtasks[0].id,
          user_id,
        }),
      ]) {
        expect(result.isError).toBe(true);
        answers.add(wordsOf(result));
      }
    }
    expect(answers.size).toBe(1);
    expect(await prisma.goalShare.count()).toBe(0);
    expect(await prisma.subtaskShare.count()).toBe(0);
  });
});

describe("submitting", () => {
  it("submits, opens again and submits again, keeping the first time", async () => {
    const m = await aPerson();
    const week = await aWeek(m, []);
    expect(wordsOf(await callTool(m, "submit_goals"))).toBe(
      "Add at least one goal before submitting.",
    );
    await prisma.goal.create({
      data: { weekId: week.id, title: "One", position: 1 },
    });
    const state = () =>
      prisma.week.findUniqueOrThrow({ where: { id: week.id } });
    await callTool(m, "submit_goals");
    const { submittedAt, goalsLocked } = await state();
    expect(goalsLocked).toBe(true);
    expect(wordsOf(await callTool(m, "submit_goals"))).toContain(
      "already submitted",
    );
    await callTool(m, "reopen_goals");
    expect(await state()).toMatchObject({ goalsLocked: false, submittedAt });
    expect(wordsOf(await callTool(m, "reopen_goals"))).toContain(
      "already open",
    );
    expect(wordsOf(await callTool(m, "submit_goals"))).toContain(
      "stays the first one",
    );
    expect(await state()).toMatchObject({ goalsLocked: true, submittedAt });
  });

  it("does the same for the month and leaves the week alone", async () => {
    const m = await aPerson();
    const week = await aWeek(m, [{ title: "W" }]);
    const month = await aMonth(m, [{ title: "M" }]);
    await callTool(m, "submit_goals", { scope: "month" });
    expect(
      (await prisma.month.findUniqueOrThrow({ where: { id: month.id } }))
        .goalsLocked,
    ).toBe(true);
    expect(
      (await prisma.week.findUniqueOrThrow({ where: { id: week.id } }))
        .goalsLocked,
    ).toBe(false);
    await callTool(m, "reopen_goals", { scope: "month" });
    expect(
      (await prisma.month.findUniqueOrThrow({ where: { id: month.id } }))
        .goalsLocked,
    ).toBe(false);
  });
});

describe("start_new_week", () => {
  const setUp = async () => {
    const m = await aPerson();
    const week = await aWeek(m, [
      {
        title: "Half",
        priority: "MEDIUM",
        manualPercent: 50,
        subtasks: {
          create: [
            { title: "Done", position: 1, isDone: true },
            { title: "Not", position: 2 },
          ],
        },
      },
      { title: "Whole", manualPercent: 100 },
    ]);
    return { m, week, half: week.goals[0], whole: week.goals[1] };
  };
  const weeks = (m: User) => prisma.week.count({ where: { userId: m.id } });

  it("closes the week and copies what was chosen, due on the new week's last day", async () => {
    at(SATURDAY);
    const { m, week, half, whole } = await setUp();
    const result = await callTool(m, "start_new_week", {
      week_id: week.id,
      reasons: [{ goal_id: half.id, reason: "Fell ill" }],
      carry_over: [{ goal_id: half.id }],
    });
    expect(result.structuredContent).toMatchObject({
      starts: "2026-12-28",
      ends: "2027-01-03",
      goals: [
        {
          title: "Half",
          priority: "medium",
          deadline: "2027-01-03",
          subtasks: [
            { title: "Done", done: true },
            { title: "Not", done: false },
          ],
        },
      ],
    });
    expect((await goalNow(half.id)).incompleteReason).toBe("Fell ill");
    expect((await goalNow(whole.id)).completedAt).not.toBeNull();
    expect(
      await prisma.week.findUniqueOrThrow({ where: { id: week.id } }),
    ).toMatchObject({ isCurrent: false });

    // Asked again with the same id, it does not close the new one too.
    const again = await callTool(m, "start_new_week", {
      week_id: week.id,
      carry_over: [],
    });
    expect(again.isError).toBe(true);
    expect(wordsOf(again)).toContain("isn't the current week");
    expect(await weeks(m)).toBe(2);
  });

  it("changes nothing without every reason, before Friday noon, or for a goal that isn't there", async () => {
    at(WEDNESDAY);
    const { m, week, half } = await setUp();
    const reasons = [{ goal_id: half.id, reason: "Fell ill" }];
    const ask = async (more: object) => {
      forgetHits();
      return callTool(m, "start_new_week", {
        week_id: week.id,
        reasons,
        carry_over: [],
        ...more,
      });
    };
    // An earlier start is no way round Friday noon.
    for (const more of [{}, { start_date: "2026-12-14" }])
      expect(wordsOf(await ask(more))).toContain("isn't over yet");

    at(SATURDAY);
    for (const [more, words] of [
      [{ reasons: [] }, "Still missing: “Half”"],
      [
        { reasons: [...reasons, { goal_id: "other", reason: "?" }] },
        "needs a reason",
      ],
      [{ carry_over: [{ goal_id: "other" }] }, "can be carried over"],
      [{ start_date: "2027-01-04" }, "can't be later than 2026-12-28"],
      // A slip of the year.
      [{ start_date: "2025-12-28" }, "before the week being closed began"],
    ] as const) {
      const result = await ask(more);
      expect(result.isError).toBe(true);
      expect(wordsOf(result)).toContain(words);
    }
    expect((await callTool(m, "start_new_week", { week_id: week.id })).isError)
      // Copying nothing has to be said, not forgotten.
      .toBe(true);
    expect(await weeks(m)).toBe(1);
    expect((await goalNow(half.id)).incompleteReason).toBeNull();
  });

  it("is somebody's own week and nobody else's", async () => {
    at(SATURDAY);
    const { week } = await setUp();
    const other = await aPerson();
    const result = await callTool(other, "start_new_week", {
      week_id: week.id,
      carry_over: [],
    });
    expect(result.isError).toBe(true);
    expect(
      await prisma.week.findUniqueOrThrow({ where: { id: week.id } }),
    ).toMatchObject({ isCurrent: true });
  });

  it("hands on what was delegated over the weekend without asking about it", async () => {
    at(SATURDAY);
    const [m, giver] = [await aPerson(), await aPerson({ name: "Giver" })];
    const mine = await aWeek(m, []);
    const theirs = await aWeek(giver, [{ title: "For next week" }]);
    await callTool(giver, "delegate_goal", {
      goal_id: theirs.goals[0].id,
      user_id: m.id,
    });
    const result = await callTool(m, "start_new_week", {
      week_id: mine.id,
      carry_over: [],
    });
    expect(result.structuredContent).toMatchObject({
      goals: [{ title: "For next week", from: "Giver" }],
    });
  });

  it("follows on from the week being closed, not from today", async () => {
    at(new Date("2027-01-13T08:00:00Z"));
    const m = await aPerson();
    const week = await aWeek(m, []);
    const result = await callTool(m, "start_new_week", {
      week_id: week.id,
      carry_over: [],
    });
    expect(result.structuredContent).toMatchObject({
      starts: nextWeekBounds(week.endDate).start.toISOString().slice(0, 10),
    });
  });
});

describe("start_new_month", () => {
  const first_goal = {
    title: "Begin",
    priority: "high",
    deadline: "2027-01-20",
  };

  it("closes the month and opens the next, submitted, with its first goal", async () => {
    const m = await aPerson();
    const month = await aMonth(m, [{ title: "Short", manualPercent: 20 }]);
    const missing = await callTool(m, "start_new_month", {
      month_id: month.id,
      first_goal,
    });
    expect(missing.isError).toBe(true);
    expect(wordsOf(missing)).toContain("“Short”");

    const args = {
      month_id: month.id,
      reasons: [{ goal_id: month.goals[0].id, reason: "Too much" }],
      first_goal,
    };
    const result = await callTool(m, "start_new_month", args);
    expect(result.structuredContent).toMatchObject({
      month: "January 2027",
      goals: [{ title: "Begin", priority: "high", deadline: "2027-01-20" }],
    });
    expect(
      await prisma.month.findFirstOrThrow({
        where: { userId: m.id, isCurrent: true },
      }),
    ).toMatchObject({ goalsLocked: true, submittedAt: expect.any(Date) });

    forgetHits();
    const again = await callTool(m, "start_new_month", {
      ...args,
      reasons: [],
    });
    expect(again.isError).toBe(true);
    expect(await prisma.month.count({ where: { userId: m.id } })).toBe(2);
  });
});
