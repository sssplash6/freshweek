import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ALL_GUIDES } from "@/lib/guidelines";
import { forgetHits } from "@/lib/mcp/limits";
import { prisma } from "@/lib/prisma";
import { getWeekBounds } from "@/lib/weeks";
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

const at = (now: string) =>
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
const WEDNESDAY = "2026-12-23T08:00:00Z";

describe("get_dashboard", () => {
  it("sums up where one stands, in dollars and goals of one's own", async () => {
    at(WEDNESDAY);
    const [m, other] = [await aPerson(), await aPerson()];
    const { start, end } = getWeekBounds();
    await prisma.week.create({
      data: {
        userId: m.id,
        startDate: start,
        endDate: end,
        isCurrent: true,
        goals: {
          create: [
            {
              title: "Open",
              position: 1,
              manualPercent: 40,
              deadline: new Date("2026-12-25T23:59:00Z"),
            },
            { title: "Finished", position: 2, completedAt: new Date() },
          ],
        },
      },
    });
    await prisma.penalty.createMany({
      data: [
        { userId: m.id, type: "OTHER", amount: 20, paidAmount: 5 },
        {
          userId: m.id,
          type: "OTHER",
          amount: 40,
          paidAmount: 40,
          paidAt: new Date(),
        },
        { userId: other.id, type: "OTHER", amount: 100 },
      ],
    });
    await prisma.bonus.createMany({
      data: [
        { userId: m.id, amount: 30, note: "Well done" },
        { userId: other.id, amount: 70, note: "Theirs" },
      ],
    });
    await prisma.assignedTask.createMany({
      data: [
        { userId: m.id, title: "To do" },
        { userId: m.id, title: "Did", completedAt: new Date() },
        { userId: other.id, title: "Not yours" },
      ],
    });

    const result = await callTool(m, "get_dashboard");
    expect(result.structuredContent).toMatchObject({
      week: {
        starts: "2026-12-21",
        percent: 70,
        goals: 2,
        submitted: null,
        submit_reminder: false,
        next_week_can_be_started: false,
      },
      unfinished_goals: [
        { title: "Open", percent: 40, deadline: "2026-12-25" },
      ],
      open_assigned_tasks: [{ title: "To do", for: "week" }],
      fines_owed_usd: 15,
      rewards_usd: 30,
      waiting_on_you: { birthday_missing: true },
    });
    const said = JSON.stringify(result);
    for (const word of [
      "Not yours",
      "sign_ups",
      "todays_reports",
      "content_plan",
    ])
      expect(said).not.toContain(word);
  });

  it("issues the fine that opening the dashboard would, once", async () => {
    // A lead with no week submitted, two hours after Sunday's deadline.
    at("2026-12-27T14:00:00Z");
    const lead = await aPerson({ role: "LEAD" });
    await prisma.user.update({
      where: { id: lead.id },
      data: { createdAt: new Date("2026-01-01T00:00:00Z") },
    });
    for (let n = 0; n < 2; n++)
      expect(
        (await callTool(lead, "get_dashboard")).structuredContent,
      ).toMatchObject({
        fines_owed_usd: 20,
        week: { submit_reminder: true },
      });
    expect(await prisma.penalty.count({ where: { userId: lead.id } })).toBe(1);
  });

  it("says how to be paid is missing, and never what is on file", async () => {
    const m = await aPerson();
    const now = new Date();
    const pay = await prisma.payrollSubmission.create({
      data: {
        user: { connect: { id: m.id } },
        period: {
          create: {
            year: 2026,
            month: 11,
            startsAt: now,
            endsAt: now,
            filingOpensAt: now,
            filingClosesAt: now,
            remindAt: now,
          },
        },
        baseSalary: 1,
        netTotal: 1,
        paymentMethod: "WISE_USD",
        paymentDetails: { email: "", holder: "Private Holder" },
      },
    });
    const missing = await callTool(m, "get_dashboard");
    expect(missing.structuredContent).toMatchObject({
      waiting_on_you: {
        pay_request: { url: expect.stringMatching(/\/payroll$/) },
      },
    });
    expect(JSON.stringify(missing)).not.toMatch(/Private Holder|wise/i);

    await prisma.payrollSubmission.update({
      where: { id: pay.id },
      data: { status: "PROCESSED" },
    });
    expect(JSON.stringify(await callTool(m, "get_dashboard"))).not.toContain(
      "pay_request",
    );
  });

  it("shows the queue and the reports only to those the dashboard shows them to", async () => {
    vi.stubEnv("ADMIN_EMAILS", "boss@test.invalid");
    const boss = await aPerson({ email: "boss@test.invalid" });
    const lead = await aPerson({ role: "LEAD" });
    const member = await aPerson();
    const { departmentId } = await prisma.departmentMembership.findFirstOrThrow(
      { where: { userId: lead.id } },
    );
    await prisma.user.create({
      data: {
        email: anEmail(),
        name: "At The Door",
        requestedDepartmentId: departmentId,
      },
    });
    await prisma.user.create({ data: { email: anEmail(), name: "Unowned" } });
    const seen = async (user: typeof boss) =>
      (
        (await callTool(user, "get_dashboard")).structuredContent as {
          waiting_on_you: { sign_ups?: { count: number; summary: string } };
        }
      ).waiting_on_you.sign_ups;
    expect((await seen(boss))?.count).toBe(2);
    expect((await seen(lead))?.summary).toContain("At The Door");
    expect(await seen(member)).toBeUndefined();
  });
});

describe("what waits on some people only", () => {
  it("is their own report, their content plan, and the reports for whoever reads them", async () => {
    at(WEDNESDAY);
    vi.stubEnv("DAILY_REPORT_EMAILS", "writes@test.invalid");
    vi.stubEnv("DAILY_REPORT_RECIPIENT", "reads@test.invalid");
    const marketing = await prisma.department.create({
      data: { name: "Marketing" },
    });
    const writes = await aPerson({
      name: "Writer Person",
      email: "writes@test.invalid",
      departmentId: marketing.id,
    });
    const reads = await aPerson({ email: "reads@test.invalid" });
    await prisma.marketingTask.create({
      data: { title: "Cut the reel", assigneeId: writes.id },
    });
    await prisma.dailyReport.create({
      data: {
        userId: writes.id,
        day: new Date("2026-12-23T00:00:00Z"),
        content: "The whole report",
        submittedAt: new Date(),
      },
    });
    expect(
      (await callTool(writes, "get_dashboard")).structuredContent,
    ).toMatchObject({
      waiting_on_you: {
        daily_report: { sent_today: expect.any(String) },
        content_plan: { open_tasks: 1, overdue_tasks: 0 },
      },
    });
    const reader = await callTool(reads, "get_dashboard");
    expect(reader.structuredContent!.todays_reports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sent: expect.any(String), late: false }),
      ]),
    );
  });
});

describe("the notepad", () => {
  it("is read and replaced by its owner, who gets the old text back", async () => {
    vi.stubEnv("NOTEPAD_EMAILS", "writer@test.invalid");
    const m = await aPerson({ email: "writer@test.invalid" });
    expect((await callTool(m, "get_notepad")).structuredContent).toMatchObject({
      text: "",
    });
    await callTool(m, "save_notepad", { text: "First" });
    const second = await callTool(m, "save_notepad", { text: "Second" });
    expect(second.structuredContent).toMatchObject({ replaced_text: "First" });
    expect((await callTool(m, "get_notepad")).structuredContent).toMatchObject({
      text: "Second",
    });
    expect(
      (await callTool(m, "save_notepad", { text: "x".repeat(20_001) })).isError,
    ).toBe(true);
    expect((await prisma.notepad.findFirstOrThrow()).body).toBe("Second");
  });

  it("is not there for anybody else, an admin included", async () => {
    vi.stubEnv("ADMIN_EMAILS", "boss@test.invalid");
    const boss = await aPerson({ email: "boss@test.invalid" });
    for (const [tool, args] of [
      ["get_notepad", {}],
      ["save_notepad", { text: "Mine" }],
    ] as const)
      expect((await callTool(boss, tool, args)).isError).toBe(true);
    expect(await prisma.notepad.count()).toBe(0);
  });
});

describe("birthdays", () => {
  it("names today's, by the Tashkent day, without the year", async () => {
    // Already the 24th in Tashkent.
    at("2026-12-23T20:00:00Z");
    const m = await aPerson();
    const one = await aPerson({ name: "Birthday Person" });
    const two = await aPerson({ name: "Yesterday's" });
    const born = (id: string, day: string) =>
      prisma.user.update({ where: { id }, data: { birthday: new Date(day) } });
    await born(one.id, "1990-12-24T00:00:00Z");
    await born(two.id, "1990-12-23T00:00:00Z");
    const result = await callTool(m, "get_birthdays_today");
    expect(result.structuredContent).toMatchObject({
      day: "2026-12-24",
      people: [
        {
          name: "Birthday Person",
          you: false,
          telegram_url: "https://t.me/test_person",
        },
      ],
    });
    expect(JSON.stringify(result)).not.toMatch(/1990|Yesterday/);
  });

  it("puts one's own on file once, and leaves one that is there", async () => {
    const m = await aPerson();
    const mine = async () =>
      (await prisma.user.findUniqueOrThrow({ where: { id: m.id } })).birthday;
    expect(
      wordsOf(await callTool(m, "set_my_birthday", { birthday: "2999-01-01" })),
    ).toContain("in the future");
    await callTool(m, "set_my_birthday", { birthday: "2000-02-29" });
    expect(await mine()).toEqual(new Date("2000-02-29T00:00:00Z"));
    expect(
      wordsOf(await callTool(m, "set_my_birthday", { birthday: "2001-01-01" })),
    ).toContain("on file already, 2000-02-29");
    expect(await mine()).toEqual(new Date("2000-02-29T00:00:00Z"));
  });
});

describe("send_feedback", () => {
  it("is kept with the sender's name, one a minute", async () => {
    const m = await aPerson();
    await callTool(m, "send_feedback", { message: "Nice" });
    expect(await prisma.feedback.findMany()).toMatchObject([
      { message: "Nice", userId: m.id, userEmail: m.email },
    ]);
    const second = await callTool(m, "send_feedback", { message: "Again" });
    expect(second.isError).toBe(true);
    expect(wordsOf(second)).toContain("give it a minute");
    expect(await prisma.feedback.count()).toBe(1);
  });
});

describe("guides", () => {
  const scoped = ALL_GUIDES.find((guide) => guide.departments !== null)!;
  const open = ALL_GUIDES.find((guide) => guide.departments === null)!;

  it("lists them all and opens those one may read", async () => {
    vi.stubEnv("ADMIN_EMAILS", "boss@test.invalid");
    const department = await prisma.department.create({
      data: { name: scoped.departments![0] },
    });
    const inside = await aPerson({ departmentId: department.id });
    const outside = await aPerson();
    const boss = await aPerson({ email: "boss@test.invalid" });
    const read = (user: typeof inside, slug: string) =>
      callTool(user, "read_guide", { slug });

    expect(
      (await callTool(outside, "list_guides")).structuredContent!.guides,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slug: scoped.slug, can_open: false }),
        expect.objectContaining({ slug: open.slug, can_open: true }),
      ]),
    );
    const refused = await read(outside, scoped.slug);
    expect(refused.isError).toBe(true);
    expect(wordsOf(refused)).not.toContain("/guidelines/file");
    for (const [user, guide] of [
      [outside, open],
      [inside, scoped],
      [boss, scoped],
    ] as const)
      expect((await read(user, guide.slug)).structuredContent).toMatchObject({
        url: `http://localhost:3000/guidelines/file/${guide.slug}`,
      });
    expect((await read(boss, "no-such-guide")).isError).toBe(true);
  });
});
