import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toYmd } from "@/lib/dates";
import { currentSubmissionCycle } from "@/lib/lateness";
import { forgetHits } from "@/lib/mcp/limits";
import { admin } from "@/lib/mcp/tools/admin";
import { meetingSlotFor } from "@/lib/meetings";
import { prisma } from "@/lib/prisma";
import { getWeekBounds } from "@/lib/weeks";
import { anEmail, aPerson, callTool, wordsOf } from "@/test/mcp";
import type { User } from "@/generated/prisma/client";

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
beforeEach(forgetHits);
afterEach(() => {
  vi.unstubAllEnvs();
});

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

async function anAdmin(): Promise<User> {
  const email = anEmail();
  vi.stubEnv("ADMIN_EMAILS", email);
  return aPerson({ name: "Ada Admin", email });
}

/** Somebody's week, `offset` weeks from the one the team is on. */
async function aWeek(
  user: User,
  offset: number,
  {
    goals = [],
    ...rest
  }: {
    goals?: { title: string; manualPercent?: number; completedAt?: Date }[];
    isCurrent?: boolean;
    submittedAt?: Date;
  } = {},
) {
  const { start, end } = getWeekBounds(currentSubmissionCycle().weekStart);
  return prisma.week.create({
    data: {
      userId: user.id,
      startDate: new Date(start.getTime() + offset * WEEK_MS),
      endDate: new Date(end.getTime() + offset * WEEK_MS),
      isCurrent: false,
      ...rest,
      goals: { create: goals.map((goal, position) => ({ ...goal, position })) },
    },
  });
}

const finesOf = (user: User) =>
  prisma.penalty.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "asc" },
  });
const noticesOf = (user: User) =>
  prisma.notification.findMany({ where: { userId: user.id } });

type Row = Record<string, unknown> & { name: string };
const rowsOf = (
  result: { structuredContent?: Record<string, unknown> },
  key: string,
) => result.structuredContent![key] as Row[];

describe("everything on the admin panel", () => {
  it("is for admins: not a department's lead, not a member", async () => {
    const [lead, member] = [
      await aPerson({ role: "LEAD" }),
      await aPerson({ name: "Mel Member" }),
    ];
    const args: Record<string, object> = {
      admin_list_logs: { kind: "fines" },
      set_attendance: { person_id: lead.id, status: "skipped" },
      move_user_week_to_current: { person_id: lead.id },
    };
    for (const tool of admin) {
      for (const user of [lead, member]) {
        forgetHits();
        const result = await callTool(user, tool.name, args[tool.name] ?? {});
        expect([tool.name, result.isError, wordsOf(result)]).toEqual([
          tool.name,
          true,
          "Your account doesn't have this on FreshWeek.",
        ]);
      }
    }
    expect(await prisma.penalty.count()).toBe(0);
    expect(await prisma.attendance.count()).toBe(0);
  });
});

describe("admin_overview", () => {
  it("counts the team, and gives the PDF as an address", async () => {
    const boss = await anAdmin();
    const lead = await aPerson({ role: "LEAD" });
    await aWeek(lead, -1, {
      isCurrent: true,
      goals: [{ title: "Old", completedAt: new Date() }, { title: "Open" }],
    });
    await prisma.penalty.create({
      data: { userId: lead.id, type: "OTHER", amount: 50, paidAmount: 20 },
    });
    await prisma.user.create({ data: { email: anEmail() } });

    const result = await callTool(boss, "admin_overview");
    expect(result.structuredContent).toMatchObject({
      people: 3,
      current_week: { people_with_goals: 0, goals_set: 0 },
      previous_week: {
        goals_set: 2,
        goals_done: 1,
        average_percent_done: 50,
        leads: 1,
        leads_who_did_not_close: 1,
      },
      fines_owed_usd: 30,
      signups_waiting: 1,
      monday_meeting: { leads: 1, leads_marked: 0 },
    });
    expect(result.structuredContent!.goals_pdf_url).toMatch(
      /\/admin\/goals-report$/,
    );
  });
});

describe("admin_list_people", () => {
  it("puts leads first, filters as the page does, and unfolds a person only when asked", async () => {
    const boss = await anAdmin();
    await aPerson({ name: "Zed Lead", role: "LEAD" });
    const member = await aPerson({ name: "Bo Member" });
    await aWeek(member, 0, {
      isCurrent: true,
      submittedAt: new Date(),
      goals: [{ title: "Ship the thing", manualPercent: 40 }],
    });
    await prisma.bonus.create({
      data: { userId: member.id, amount: 15, note: "Thanks" },
    });
    const ask = (args: object) => callTool(boss, "admin_list_people", args);

    const all = await ask({});
    expect(rowsOf(all, "people").map((p) => p.name)).toEqual([
      "Zed Lead",
      "Ada Admin",
      "Bo Member",
    ]);
    expect(rowsOf(all, "people")[2]).toMatchObject({
      goals_set: 1,
      percent_done: 40,
      late: false,
      bonuses_total_usd: 15,
    });
    expect(wordsOf(all)).not.toContain("Ship the thing");

    const names = async (filter: string) =>
      rowsOf(await ask({ filter }), "people").map((p) => p.name);
    expect(await names("submitted")).toEqual(["Bo Member"]);
    // Nobody but a lead owes one, so nobody else is missing it.
    expect(await names("not_submitted")).toEqual(["Zed Lead"]);

    const one = await ask({ person_id: member.id });
    expect(one.structuredContent).toMatchObject({
      total: 1,
      people: [
        {
          goals: [{ title: "Ship the thing", percent_done: 40, done: false }],
          bonuses: [{ amount_usd: 15, note: "Thanks", paid_out: false }],
        },
      ],
    });
    expect((await ask({ person_id: "nobody" })).isError).toBe(true);
  });

  it("says who is on another week than the team", async () => {
    const boss = await anAdmin();
    const [ahead, behind] = [
      await aPerson({ name: "Early Bird" }),
      await aPerson({ name: "Late Comer" }),
    ];
    await aWeek(ahead, 0);
    const later = await aWeek(ahead, 1, { isCurrent: true });
    const earlier = await aWeek(behind, -1, { isCurrent: true });
    const people = rowsOf(await callTool(boss, "admin_list_people"), "people");
    expect(people.find((p) => p.name === "Early Bird")).toMatchObject({
      already_on_later_week: { from: toYmd(later.startDate) },
      stuck_on_earlier_week: null,
    });
    expect(people.find((p) => p.name === "Late Comer")).toMatchObject({
      already_on_later_week: null,
      stuck_on_earlier_week: { from: toYmd(earlier.startDate) },
    });
  });

  it("brings late fines up to date first, once", async () => {
    const boss = await anAdmin();
    const lead = await aPerson({ role: "LEAD" });
    await prisma.user.update({
      where: { id: lead.id },
      data: { createdAt: new Date(Date.now() - 5 * WEEK_MS) },
    });
    const first = await callTool(boss, "admin_list_people");
    await callTool(boss, "admin_list_people");
    const fines = await finesOf(lead);
    expect(fines.map((f) => f.type)).toEqual(["LATE_SUBMISSION"]);
    expect(rowsOf(first, "people")[0].fines_owed_usd).toBe(fines[0].amount);
  });
});

describe("admin_performance_report", () => {
  it("gives the team, a person's card or a department's", async () => {
    const boss = await anAdmin();
    const dept = await prisma.department.create({ data: { name: "Design" } });
    const member = await aPerson({ name: "Dee", departmentId: dept.id });
    await aWeek(member, -1, {
      goals: [{ title: "Private words", manualPercent: 80 }],
    });
    const ask = (args: object) =>
      callTool(boss, "admin_performance_report", {
        range: "previous_week",
        ...args,
      });

    const team = await ask({});
    expect(rowsOf(team, "people")[0]).toMatchObject({
      name: "Dee",
      rank: 1,
      score: 80,
    });
    expect(rowsOf(team, "departments")[0]).toMatchObject({
      name: "Design",
      completion_percent: 80,
    });
    expect(
      (await ask({ person_id: member.id })).structuredContent,
    ).toMatchObject({
      person: { name: "Dee", weekly_goals: { set: 1, done: 0 } },
    });
    expect(
      (await ask({ department: "design" })).structuredContent,
    ).toMatchObject({
      department: {
        name: "Design",
        people: 1,
        team_by_score: [{ name: "Dee" }],
      },
    });
    expect((await ask({ person_id: "nobody" })).isError).toBe(true);
    expect((await ask({ department: "Nowhere" })).isError).toBe(true);
  });
});

describe("the logs", () => {
  it("gives each kind on its own", async () => {
    const boss = await anAdmin();
    const lead = await aPerson({ name: "Lee", role: "LEAD" });
    await prisma.penalty.create({
      data: {
        userId: lead.id,
        type: "OTHER",
        amount: 25,
        paidAmount: 25,
        paidAt: new Date(),
        note: "Kitchen",
      },
    });
    await prisma.bonus.create({ data: { userId: lead.id, amount: 70 } });
    await prisma.week.create({
      data: {
        userId: lead.id,
        startDate: new Date("2026-02-02"),
        endDate: new Date("2026-02-08"),
        submittedLate: true,
      },
    });
    await prisma.feedback.create({ data: { message: "More dark mode" } });
    const log = async (kind: string) =>
      rowsOf(await callTool(boss, "admin_list_logs", { kind }), "entries");
    expect(await log("fines")).toMatchObject([
      { name: "Lee", amount_usd: 25, note: "Kitchen" },
    ]);
    expect(await log("bonuses")).toMatchObject([
      { name: "Lee", amount_usd: 70, paid_out: false },
    ]);
    expect(await log("late_weeks")).toMatchObject([
      { name: "Lee", week_from: "2026-02-02" },
    ]);
    expect(await log("feedback")).toMatchObject([
      { from: "anonymous", message: "More dark mode" },
    ]);
  });

  it("lists what was assigned, open first", async () => {
    const boss = await anAdmin();
    const [a, b] = [await aPerson({ name: "Ann" }), await aPerson()];
    await prisma.assignedTask.createMany({
      data: [
        { userId: a.id, title: "Finished", completedAt: new Date() },
        { userId: a.id, title: "Waiting", scope: "MONTHLY" },
        { userId: b.id, title: "Somebody else's" },
      ],
    });
    const titles = async (args: object) =>
      rowsOf(
        await callTool(boss, "admin_list_assigned_tasks", args),
        "tasks",
      ).map((t) => t.title);
    expect(await titles({ person_id: a.id })).toEqual(["Waiting", "Finished"]);
    expect(await titles({ person_id: a.id, status: "done" })).toEqual([
      "Finished",
    ]);
    expect((await titles({})).at(-1)).toBe("Finished");
  });
});

describe("Monday attendance", () => {
  const mark = (boss: User, user: User, status: string) =>
    callTool(boss, "set_attendance", { person_id: user.id, status });

  it("fines a lead who skipped, tells them, and takes it off again when corrected", async () => {
    const boss = await anAdmin();
    const lead = await aPerson({ name: "Lee", role: "LEAD" });

    expect(wordsOf(await mark(boss, lead, "skipped"))).toContain("Fined $40");
    expect(await finesOf(lead)).toMatchObject([
      { type: "MEETING_SKIPPED", amount: 40, issuedById: boss.id },
    ]);
    expect(await noticesOf(lead)).toHaveLength(1);
    expect(
      (await callTool(boss, "get_monday_attendance")).structuredContent,
    ).toMatchObject({
      total: 1,
      leads: [{ name: "Lee", status: "skipped", fine_usd: 40 }],
    });

    expect(wordsOf(await mark(boss, lead, "skipped"))).toContain("already");
    expect(wordsOf(await mark(boss, lead, "late"))).toContain(
      "went from $40 to $20",
    );
    expect(wordsOf(await mark(boss, lead, "attended"))).toContain("taken off");
    expect(await finesOf(lead)).toEqual([]);
    expect(await noticesOf(lead)).toHaveLength(1);
  });

  it("charges more for the second skip in a row, and leaves a paid fine alone", async () => {
    const boss = await anAdmin();
    const lead = await aPerson({ role: "LEAD" });
    const lastWeek = await prisma.meeting.create({
      data: { scheduledAt: meetingSlotFor(new Date(Date.now() - WEEK_MS)) },
    });
    await prisma.attendance.create({
      data: { meetingId: lastWeek.id, userId: lead.id, status: "SKIPPED" },
    });
    await prisma.penalty.create({
      data: {
        userId: lead.id,
        type: "MEETING_SKIPPED",
        amount: 40,
        meetingId: lastWeek.id,
      },
    });
    expect(wordsOf(await mark(boss, lead, "skipped"))).toContain("Fined $60");
    await prisma.penalty.updateMany({
      where: { userId: lead.id, amount: 60 },
      data: { paidAmount: 10 },
    });
    expect(wordsOf(await mark(boss, lead, "excused"))).toContain(
      "No fine changed",
    );
    expect((await finesOf(lead)).map((f) => f.amount)).toEqual([40, 60]);
  });

  it("marks two leads at once, and one lead once by two admins", async () => {
    const [one, two] = [await anAdmin(), await anAdmin()];
    vi.stubEnv("ADMIN_EMAILS", `${one.email},${two.email}`);
    const [first, second] = [
      await aPerson({ role: "LEAD" }),
      await aPerson({ role: "LEAD" }),
    ];
    const all = await Promise.all([
      mark(one, first, "skipped"),
      mark(two, second, "late"),
      mark(two, first, "skipped"),
    ]);
    for (const result of all)
      expect(result.isError, wordsOf(result)).toBeFalsy();
    expect(await prisma.meeting.count()).toBe(1);
    expect(await finesOf(first)).toHaveLength(1);
    expect(await finesOf(second)).toHaveLength(1);
  });

  it("marks nobody who isn't expected there", async () => {
    const boss = await anAdmin();
    const mini = await prisma.department.create({
      data: { name: "Alumni", mini: true },
    });
    const [member, head] = [
      await aPerson({ name: "Mel" }),
      await aPerson({ role: "LEAD", departmentId: mini.id }),
    ];
    for (const user of [member, head]) {
      const result = await mark(boss, user, "skipped");
      expect([result.isError, wordsOf(result)]).toEqual([
        true,
        expect.stringContaining("doesn't lead a full department"),
      ]);
    }
    expect(
      (
        await callTool(boss, "set_attendance", {
          person_id: "nobody",
          status: "late",
        })
      ).isError,
    ).toBe(true);
    expect(await prisma.meeting.count()).toBe(0);
    expect(await prisma.penalty.count()).toBe(0);
  });
});

describe("move_user_week_to_current", () => {
  it("opens the closed week again, and says which goals went", async () => {
    const boss = await anAdmin();
    const user = await aPerson({ name: "Early Bird" });
    const { start } = getWeekBounds(currentSubmissionCycle().weekStart);
    const closed = await aWeek(user, 0, {
      submittedAt: start,
      goals: [{ title: "Carried", manualPercent: 50 }],
    });
    await aWeek(user, 1, {
      isCurrent: true,
      goals: [{ title: "Carried", manualPercent: 50 }, { title: "New one" }],
    });
    const args = { person_id: user.id };
    const result = await callTool(boss, "move_user_week_to_current", args);
    expect(result.structuredContent).toMatchObject({
      week_from: toYmd(start),
      goals: 2,
      deleted_goals: ["Carried"],
    });
    expect(
      await prisma.week.findMany({
        where: { userId: user.id },
        select: { id: true, isCurrent: true },
      }),
    ).toEqual([{ id: closed.id, isCurrent: true }]);

    // Done, so there is nothing for a second one to do.
    expect(
      wordsOf(await callTool(boss, "move_user_week_to_current", args)),
    ).toContain("Nothing was changed");
  });

  it("slides a chain of weeks opened too early back by one each", async () => {
    const boss = await anAdmin();
    const user = await aPerson();
    const { start } = getWeekBounds(currentSubmissionCycle().weekStart);
    const before = (weeks: number) =>
      new Date(start.getTime() - weeks * WEEK_MS);
    // Handed in a week before its dates, each of them.
    const oldest = await aWeek(user, -1, {
      submittedAt: before(2),
      goals: [{ title: "Oldest", completedAt: before(2) }],
    });
    const middle = await aWeek(user, 0, {
      submittedAt: before(1),
      goals: [{ title: "Middle", completedAt: before(1) }],
    });
    const live = await aWeek(user, 1, {
      isCurrent: true,
      submittedAt: start,
      goals: [{ title: "Live" }],
    });
    const result = await callTool(boss, "move_user_week_to_current", {
      person_id: user.id,
    });
    expect(wordsOf(result)).toContain("No goal was deleted.");
    const weeks = await prisma.week.findMany({
      where: { userId: user.id },
      orderBy: { startDate: "asc" },
      select: { id: true, startDate: true, isCurrent: true },
    });
    expect(weeks).toEqual([
      { id: oldest.id, startDate: before(2), isCurrent: false },
      { id: middle.id, startDate: before(1), isCurrent: false },
      { id: live.id, startDate: start, isCurrent: true },
    ]);
  });

  it("brings a stuck week forward, to be submitted again", async () => {
    const boss = await anAdmin();
    const user = await aPerson();
    const week = await aWeek(user, -1, {
      isCurrent: true,
      submittedAt: new Date(),
      goals: [{ title: "Still here" }],
    });
    const result = await callTool(boss, "move_user_week_to_current", {
      person_id: user.id,
    });
    expect(wordsOf(result)).toContain("No goal was deleted.");
    expect(
      await prisma.week.findUniqueOrThrow({ where: { id: week.id } }),
    ).toMatchObject({
      startDate: getWeekBounds(currentSubmissionCycle().weekStart).start,
      submittedAt: null,
    });
    expect(
      (
        await callTool(boss, "move_user_week_to_current", {
          person_id: "nobody",
        })
      ).isError,
    ).toBe(true);
  });
});
