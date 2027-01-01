import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetHits } from "@/lib/mcp/limits";
import { prisma } from "@/lib/prisma";
import { aPerson, callTool, wordsOf } from "@/test/mcp";
import { DEC_WINDOW, FakeFreshlog, makeDepartment, seat } from "@/test/payroll";
import type { User } from "@/generated/prisma/client";

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
vi.mock("@/lib/email", () => ({
  sendEmail: vi.fn(async () => true),
  sendEmails: vi.fn(async () => true),
}));
const payroll = vi.hoisted(() => ({ open: true }));
// December as an ordinary month, whatever month is held open by hand.
vi.mock("@/lib/payrollTypes", async (original) => ({
  ...(await original<typeof import("@/lib/payrollTypes")>()),
  isPayrollOpenFor: () => payroll.open,
  PAYROLL_HELD_OPEN: null,
  isHeldOpenPeriod: () => false,
}));

const FINANCE = "finance@test.invalid";
const ADMIN = "admin@test.invalid";
const OBSERVER = "observer@test.invalid";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DEC_WINDOW);
  vi.stubEnv("PAYROLL_FINANCE_EMAILS", FINANCE);
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PAYROLL_OBSERVER_EMAILS", OBSERVER);
  vi.stubEnv("FRESHLOG_URL", "");
  vi.stubEnv("FRESHLOG_API_SECRET", "");
  payroll.open = true;
  forgetHits();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const NOT_THERE = "cmnothing0000000000000000";
type Answer = Awaited<ReturnType<typeof callTool>>;
const body = <T>(answer: Answer) => answer.structuredContent as T;

/** A department with its lead and one member, the reviewers, and the lead of another department. */
async function company() {
  const research = await makeDepartment("Research");
  const admissions = await makeDepartment("Admissions");
  const reviewers = await makeDepartment("Office");
  const lead = await aPerson({
    name: "Lena Lead",
    role: "LEAD",
    departmentId: research.id,
  });
  const otherLead = await aPerson({
    name: "Otto Lead",
    role: "LEAD",
    departmentId: admissions.id,
  });
  const member = await aPerson({
    name: "Mira Member",
    departmentId: research.id,
  });
  const inOffice = (name: string, email: string) =>
    aPerson({ name, email, departmentId: reviewers.id });
  return {
    research,
    admissions,
    lead,
    otherLead,
    member,
    finance: await inOffice("Fay Finance", FINANCE),
    admin: await inOffice("Ada Admin", ADMIN),
    observer: await inOffice("Olga Observer", OBSERVER),
  };
}

const requestOf = (user: User) =>
  prisma.payrollSubmission.findFirstOrThrow({
    where: { userId: user.id },
    include: {
      expenses: { orderBy: { position: "asc" } },
      bonusLines: true,
      fineLines: true,
      parts: { orderBy: { position: "asc" } },
    },
  });

/** Files for somebody through the tool, and returns the request's id. */
async function filed(user: User, args: Record<string, unknown> = {}) {
  const sent = await callTool(user, "submit_pay_request", {
    ...("department_salaries" in args ? {} : { salary_usd: 1000 }),
    pay_by: "cash_uzbekistan",
    ...args,
  });
  expect(sent.isError, wordsOf(sent)).toBeFalsy();
  return body<{ request_id: string }>(sent).request_id;
}

/** Somebody paid by two departments, $400 by the first and $600 by the second. */
async function inTwo(c: Awaited<ReturnType<typeof company>>) {
  await seat(c.member.id, c.admissions.id);
  return filed(c.member, {
    department_salaries: [
      { department_id: c.research.id, salary_usd: 400 },
      { department_id: c.admissions.id, salary_usd: 600 },
    ],
    extras_department_id: c.research.id,
  });
}

/** Both answers are refusals, in the same words. */
async function sameWords(
  user: User,
  tool: string,
  theirs: Record<string, unknown>,
  none: Record<string, unknown>,
) {
  const [one, other] = [
    await callTool(user, tool, theirs),
    await callTool(user, tool, none),
  ];
  expect(one.isError, tool).toBe(true);
  expect(wordsOf(one)).toBe(wordsOf(other));
}

describe("who can look", () => {
  it("shows everybody's requests to reviewers and to nobody else", async () => {
    const c = await company();
    const id = await filed(c.member);
    for (const who of [c.finance, c.admin, c.observer]) {
      const list = await callTool(who, "list_pay_requests");
      expect(list.structuredContent).toMatchObject({
        month: "2026-12",
        total: 1,
        requests: [{ request_id: id, person: "Mira Member" }],
      });
    }
    for (const who of [c.member, c.lead, c.otherLead])
      for (const tool of [
        "list_pay_requests",
        "get_payout_sheet",
        "get_payroll_stats",
        "list_hourly_mentors",
      ])
        expect((await callTool(who, tool)).isError, tool).toBe(true);
  });

  it("opens a request for its lead, and denies it exists to another lead", async () => {
    const c = await company();
    const id = await filed(c.member, {
      expenses: [{ label: "Taxi", amount_usd: 7.5 }],
    });
    const seen = await callTool(c.lead, "get_pay_request", { request_id: id });
    expect(seen.structuredContent).toMatchObject({
      person: { name: "Mira Member" },
      net_usd: 1008,
      expenses: [{ label: "Taxi", amount_usd: 7.5 }],
      you_can: ["approve_pay_request", "send_back_pay_request"],
    });
    await sameWords(
      c.otherLead,
      "get_pay_request",
      { request_id: id },
      { request_id: NOT_THERE },
    );
    expect(
      (await callTool(c.member, "get_pay_request", { request_id: id })).isError,
    ).toBe(true);
    expect(
      body<{ you_can: string[] }>(
        await callTool(c.observer, "get_pay_request", { request_id: id }),
      ).you_can,
    ).toEqual([]);
  });

  it("gives a lead their own team and says who hasn't filed", async () => {
    const c = await company();
    const id = await filed(c.member);
    await filed(c.otherLead);
    const desk = await callTool(c.lead, "get_team_pay_requests");
    expect(desk.structuredContent).toMatchObject({
      totals: {
        requests: 1,
        requested_usd: 1000,
        waiting_for_your_approval: 1,
      },
      requests: [{ request_id: id, waits_for_your_approval: true }],
      not_filed: ["Lena Lead"],
    });
    const missing = await callTool(c.lead, "list_not_filed");
    expect(
      body<{ people: { name: string }[] }>(missing).people.map((p) => p.name),
    ).toEqual(["Lena Lead"]);
    const all = await callTool(c.finance, "list_not_filed");
    expect(body<{ total: number }>(all).total).toBe(4);
    expect((await callTool(c.member, "list_not_filed")).isError).toBe(true);
  });

  it("refuses a month or a department that isn't there instead of answering about another", async () => {
    const c = await company();
    for (const tool of [
      "list_pay_requests",
      "get_payout_sheet",
      "get_payroll_stats",
      "list_not_filed",
    ]) {
      const none = await callTool(c.finance, tool, { month: "2020-01" });
      expect(wordsOf(none), tool).toMatch(/^month: /);
    }
    expect(
      wordsOf(
        await callTool(c.lead, "get_team_pay_requests", { month: "2020-01" }),
      ),
    ).toMatch(/^month: /);
    for (const tool of ["list_pay_requests", "get_payroll_stats"])
      expect(
        wordsOf(await callTool(c.finance, tool, { department: "Nowhere" })),
      ).toMatch(/^department: /);
  });

  it("narrows, sorts and adds up the month", async () => {
    const c = await company();
    await filed(c.member, { salary_usd: 300 });
    await filed(c.otherLead, { salary_usd: 900 });
    const list = async (args: Record<string, unknown>) =>
      body<{
        requests: { person: string }[];
        totals: { month_usd: number };
      }>(await callTool(c.finance, "list_pay_requests", args));
    const people = async (args: Record<string, unknown>) =>
      (await list(args)).requests.map((r) => r.person);
    expect(await people({ sort: "amount" })).toEqual([
      "Otto Lead",
      "Mira Member",
    ]);
    expect(await people({ sort: "name" })).toEqual([
      "Mira Member",
      "Otto Lead",
    ]);
    expect(await people({ search: "mira" })).toEqual(["Mira Member"]);
    expect(await people({ status: "processed" })).toEqual([]);
    expect((await list({ department: "Research" })).totals.month_usd).toBe(300);
    expect((await list({})).totals.month_usd).toBe(1200);
  });
});

describe("while payroll is closed", () => {
  it("stays a record for admins and observers, and does nothing for anybody", async () => {
    const c = await company();
    const id = await filed(c.member);
    payroll.open = false;
    for (const who of [c.admin, c.observer]) {
      const list = await callTool(who, "list_pay_requests");
      expect(body<{ total: number }>(list).total).toBe(1);
      const one = await callTool(who, "get_pay_request", { request_id: id });
      expect(body<{ you_can: string[] }>(one).you_can).toEqual([]);
      const sheet = await callTool(who, "get_payout_sheet");
      expect(sheet.isError).toBeFalsy();
    }
    for (const [who, tool, args] of [
      [c.finance, "list_pay_requests", {}],
      [c.finance, "confirm_payments", { request_ids: [id] }],
      [c.finance, "decline_pay_request", { request_id: id, note: "No" }],
      [c.admin, "record_payout_figures", { request_id: id, wise_fee: 1 }],
      [c.admin, "get_payroll_stats", {}],
      [c.lead, "get_team_pay_requests", {}],
      [c.lead, "get_pay_request", { request_id: id }],
      [c.lead, "approve_pay_request", { request_id: id }],
      [c.member, "get_payroll_status", {}],
      [c.member, "submit_pay_request", { replace_request_id: id }],
      [c.member, "get_payroll_document", { kind: "invoice", id }],
    ] as const)
      expect(wordsOf(await callTool(who, tool, args)), tool).toBe(
        "Payroll is closed right now.",
      );
    expect((await requestOf(c.member)).status).toBe("WITH_LEAD");
  });
});

describe("a lead's decision", () => {
  it("passes a request on to finance", async () => {
    const c = await company();
    const id = await filed(c.member);
    await sameWords(
      c.otherLead,
      "approve_pay_request",
      { request_id: id },
      { request_id: NOT_THERE },
    );
    for (const who of [c.member, c.finance])
      expect(
        (await callTool(who, "approve_pay_request", { request_id: id }))
          .isError,
      ).toBe(true);
    expect((await requestOf(c.member)).status).toBe("WITH_LEAD");

    const approved = await callTool(c.lead, "approve_pay_request", {
      request_id: id,
    });
    expect(wordsOf(approved)).toMatch(/is with finance/);
    expect((await requestOf(c.member)).status).toBe("SUBMITTED");
  });

  it("never crosses one sent at the same moment by another lead", async () => {
    const c = await company();
    const second = await aPerson({
      name: "Lola Lead",
      role: "LEAD",
      departmentId: c.research.id,
    });
    const id = await filed(c.member);
    const [approved, back] = await Promise.all([
      callTool(c.lead, "approve_pay_request", { request_id: id }),
      callTool(second, "send_back_pay_request", {
        request_id: id,
        note: "Fix it",
      }),
    ]);
    // Whichever came first, the other is told what stands and not that it worked.
    expect([approved, back].filter((one) => one.isError)).toHaveLength(1);
    const { status } = await requestOf(c.member);
    expect(status === "SUBMITTED").toBe(!approved.isError);
  });

  it("sends it back with the note", async () => {
    const c = await company();
    const id = await filed(c.member);
    const note = { note: "Add the receipt" };
    await sameWords(
      c.otherLead,
      "send_back_pay_request",
      { request_id: id, ...note },
      { request_id: NOT_THERE, ...note },
    );
    await callTool(c.lead, "send_back_pay_request", {
      request_id: id,
      ...note,
    });
    expect((await requestOf(c.member)).status).toBe("DECLINED");
    expect(
      await prisma.notification.count({
        where: { userId: c.member.id, message: { contains: note.note } },
      }),
    ).toBe(1);
  });

  it("covers only their part, and no longer sends back what they approved", async () => {
    const c = await company();
    const id = await inTwo(c);
    const first = await callTool(c.lead, "approve_pay_request", {
      request_id: id,
    });
    expect(wordsOf(first)).toMatch(/waits for the lead of Admissions/);
    expect((await requestOf(c.member)).status).toBe("WITH_LEAD");
    for (const [tool, args] of [
      ["approve_pay_request", {}],
      ["send_back_pay_request", { note: "Wait" }],
    ] as const)
      expect(
        wordsOf(
          await callTool(c.lead, tool, {
            request_id: id,
            ...args,
            allow_repeat: true,
          }),
        ),
      ).toMatch(/already approved/);
    await callTool(c.otherLead, "approve_pay_request", { request_id: id });
    expect((await requestOf(c.member)).status).toBe("SUBMITTED");
  });
});

describe("confirm_payments", () => {
  it("pays the ones it can and names the ones it can't", async () => {
    const c = await company();
    await prisma.penalty.create({ data: { userId: c.member.id, amount: 30 } });
    const good = await filed(c.member);
    await callTool(c.lead, "approve_pay_request", { request_id: good });
    const drifted = await filed(c.otherLead);
    await callTool(c.otherLead, "approve_pay_request", { request_id: drifted });
    // The fines of the second change after filing, so it can't be paid as it is.
    await prisma.payrollFineLine.create({
      data: {
        submissionId: drifted,
        amount: 10,
        type: "OTHER",
        issuedAt: DEC_WINDOW,
      },
    });

    const answer = await callTool(c.finance, "confirm_payments", {
      request_ids: [good, drifted, NOT_THERE],
    });
    expect(answer.isError).toBeFalsy();
    expect(answer.structuredContent).toMatchObject({
      paid: [{ request_id: good, status: "processed", paid_usd: 970 }],
      failed: [
        { request_id: drifted, person: "Otto Lead" },
        { request_id: NOT_THERE },
      ],
    });
    expect((await prisma.penalty.findFirstOrThrow()).paidAmount).toBe(30);
    expect((await requestOf(c.otherLead)).status).toBe("SUBMITTED");
  });

  it("doesn't pay past a lead unless finance says so", async () => {
    const c = await company();
    const id = await filed(c.member);
    const early = await callTool(c.finance, "confirm_payments", {
      request_ids: [id],
    });
    expect(early.isError).toBe(true);
    expect(wordsOf(early)).toContain("Mira Member");
    expect((await requestOf(c.member)).status).toBe("WITH_LEAD");
    await callTool(c.finance, "confirm_payments", {
      request_ids: [id],
      even_without_lead_approval: true,
    });
    expect((await requestOf(c.member)).status).toBe("PROCESSED");
  });

  it("lets a lead pay their people, not themselves or another team", async () => {
    const c = await company();
    const id = await filed(c.member);
    const own = await filed(c.lead);
    await callTool(c.lead, "approve_pay_request", { request_id: own });

    const early = await callTool(c.lead, "confirm_payments", {
      request_ids: [id],
      even_without_lead_approval: true,
    });
    expect(wordsOf(early)).toMatch(/haven't approved/);
    await callTool(c.lead, "approve_pay_request", { request_id: id });

    const outside = await callTool(c.otherLead, "confirm_payments", {
      request_ids: [id],
    });
    expect(outside.isError).toBe(true);
    expect(wordsOf(outside)).not.toContain("Mira");
    expect(wordsOf(outside).replaceAll(id, NOT_THERE)).toBe(
      wordsOf(
        await callTool(c.otherLead, "confirm_payments", {
          request_ids: [NOT_THERE],
        }),
      ),
    );
    for (const who of [c.member, c.admin, c.observer])
      expect(
        (await callTool(who, "confirm_payments", { request_ids: [id] }))
          .isError,
      ).toBe(true);

    const paid = await callTool(c.lead, "confirm_payments", {
      request_ids: [id, own],
    });
    expect(paid.structuredContent).toMatchObject({
      paid: [{ request_id: id }],
      failed: [{ request_id: own }],
    });
    expect((await requestOf(c.lead)).status).toBe("SUBMITTED");
  });

  it("is a department at a time for a lead, and so is undoing it", async () => {
    const c = await company();
    const id = await inTwo(c);
    await callTool(c.lead, "approve_pay_request", { request_id: id });
    await callTool(c.otherLead, "approve_pay_request", { request_id: id });
    const part = await callTool(c.lead, "confirm_payments", {
      request_ids: [id],
    });
    expect(part.structuredContent).toMatchObject({
      paid: [
        { paid_usd: 400, still_to_pay_usd: 600, status_label: "Partly paid" },
      ],
    });
    expect(
      (
        await callTool(c.finance, "decline_pay_request", {
          request_id: id,
          note: "Wrong",
        })
      ).isError,
    ).toBe(true);

    expect(
      wordsOf(await callTool(c.otherLead, "undo_payment", { request_id: id })),
    ).toMatch(/None of it was paid by your department/);
    // The website has no button for it on finance's panel.
    expect(
      (await callTool(c.finance, "undo_payment", { request_id: id })).isError,
    ).toBe(true);
    const undone = await callTool(c.lead, "undo_payment", { request_id: id });
    expect(wordsOf(undone)).toMatch(/^Undone for Research \$400/);
    expect(
      (await requestOf(c.member)).parts.every((p) => p.paidAt === null),
    ).toBe(true);
  });

  it("counts for a lead what they paid, and not what another lead paid beside them", async () => {
    const c = await company();
    const id = await inTwo(c);
    await callTool(c.lead, "approve_pay_request", { request_id: id });
    await callTool(c.otherLead, "approve_pay_request", { request_id: id });
    const both = await Promise.all(
      [c.lead, c.otherLead].map((who) =>
        callTool(who, "confirm_payments", { request_ids: [id] }),
      ),
    );
    expect(
      both.map((one) => body<{ paid: object[] }>(one).paid[0]),
    ).toMatchObject([{ paid_usd: 400 }, { paid_usd: 600 }]);
    for (const [who, words] of [
      [c.lead, "Research $400"],
      [c.otherLead, "Admissions $600"],
    ] as const)
      expect(
        wordsOf(await callTool(who, "undo_payment", { request_id: id })),
      ).toMatch(`Undone for ${words}: `);
  });

  it("names each person, month and amount, and who can take it back", async () => {
    const c = await company();
    const id = await filed(c.member);
    await callTool(c.lead, "approve_pay_request", { request_id: id });
    const paid = await callTool(c.finance, "confirm_payments", {
      request_ids: [id],
    });
    expect(wordsOf(paid)).toContain("Mira Member, December 2026: $1,000");
    expect(wordsOf(paid)).toMatch(/only that person's department lead/);
    expect(paid.structuredContent).toMatchObject({
      paid: [{ request_id: id, month: "2026-12", paid_usd: 1000 }],
    });
  });

  it("gives the fines back when it is undone", async () => {
    const c = await company();
    await prisma.penalty.create({ data: { userId: c.member.id, amount: 30 } });
    const id = await filed(c.member);
    await callTool(c.lead, "approve_pay_request", { request_id: id });
    await callTool(c.lead, "confirm_payments", { request_ids: [id] });
    await sameWords(
      c.otherLead,
      "undo_payment",
      { request_id: id },
      { request_id: NOT_THERE },
    );
    await callTool(c.lead, "undo_payment", { request_id: id });
    expect((await requestOf(c.member)).status).toBe("SUBMITTED");
    expect((await prisma.penalty.findFirstOrThrow()).paidAmount).toBe(0);
  });
});

describe("finance's own tools", () => {
  it("declines with a note", async () => {
    const c = await company();
    const id = await filed(c.member);
    const args = { request_id: id, note: "Wrong month" };
    for (const who of [c.lead, c.admin, c.observer, c.member])
      expect((await callTool(who, "decline_pay_request", args)).isError).toBe(
        true,
      );
    const declined = await callTool(c.finance, "decline_pay_request", args);
    expect(declined.structuredContent).toMatchObject({ status: "declined" });
    expect(
      wordsOf(
        await callTool(c.finance, "decline_pay_request", {
          ...args,
          request_id: NOT_THERE,
        }),
      ),
    ).toMatch(/^request_id: /);
  });

  it("changes the lines it is given and leaves the rest alone", async () => {
    const c = await company();
    for (const amount of [50, 80])
      await prisma.bonus.create({ data: { userId: c.member.id, amount } });
    await prisma.penalty.create({ data: { userId: c.member.id, amount: 30 } });
    const id = await filed(c.member, {
      expenses: [
        { label: "Taxi", amount_usd: 10 },
        { label: "Books", amount_usd: 20 },
      ],
    });
    const before = await requestOf(c.member);
    const [taxi] = before.expenses;
    const fifty = before.bonusLines.find((line) => line.amount === 50)!;
    const args = {
      request_id: id,
      reason: "The receipt says 9.50",
      expenses: [{ expense_id: taxi.id, amount_usd: 9.5 }],
      bonuses: [{ line_id: fifty.id, amount_usd: 40 }],
    };
    for (const who of [c.lead, c.admin, c.member])
      expect(
        (await callTool(who, "edit_pay_request_figures", args)).isError,
      ).toBe(true);

    const edited = await callTool(c.finance, "edit_pay_request_figures", args);
    expect(edited.isError, wordsOf(edited)).toBeFalsy();
    const now = await requestOf(c.member);
    expect(now).toMatchObject({
      baseSalary: 1000,
      bonusesTotal: 120,
      finesTotal: 30,
      expensesTotalCents: 2950,
      netTotal: 1120,
    });
    expect(now.expenses.map((e) => e.id)).toEqual(
      before.expenses.map((e) => e.id),
    );

    const unknown = await callTool(c.finance, "edit_pay_request_figures", {
      request_id: id,
      reason: "Oops",
      fines: [{ line_id: NOT_THERE, amount_usd: 0 }],
    });
    expect(wordsOf(unknown)).toMatch(/^fines: /);
    const raised = await callTool(c.finance, "edit_pay_request_figures", {
      request_id: id,
      reason: "More",
      bonuses: [{ line_id: fifty.id, amount_usd: 500 }],
    });
    expect(raised.isError).toBe(true);
    expect((await requestOf(c.member)).bonusesTotal).toBe(120);
  });

  it("adds no expense twice when the same correction comes again later", async () => {
    const c = await company();
    const id = await filed(c.member, {
      expenses: [{ label: "Books", amount_usd: 20 }],
    });
    const add = (label: string, amount_usd: number, more: object = {}) =>
      callTool(c.finance, "edit_pay_request_figures", {
        request_id: id,
        reason: "A taxi was left out",
        expenses: [{ label, amount_usd }],
        ...more,
      });
    expect((await add("Taxi", 50)).isError).toBeFalsy();
    // Once the repeat guard has forgotten the first, and in a model's own spelling.
    await prisma.mcpAnswer.deleteMany();
    for (const again of [
      await add("Taxi", 50),
      await add(" taxi", 50, { salary_usd: 1 }),
    ]) {
      expect(again.isError).toBe(true);
      expect(wordsOf(again)).toMatch(/^expenses: There is already a line/);
      expect(again.structuredContent).toBeUndefined();
    }
    expect(await requestOf(c.member)).toMatchObject({
      baseSalary: 1000,
      expensesTotalCents: 7000,
    });
    // A second taxi is another line by its words or its price.
    expect((await add("Taxi back", 50)).isError).toBeFalsy();
    expect((await add("Taxi", 12.5)).isError).toBeFalsy();
    // And one taken out may come back in the same change.
    const [books] = (await requestOf(c.member)).expenses;
    const swapped = await callTool(c.finance, "edit_pay_request_figures", {
      request_id: id,
      reason: "Entered anew",
      salary_usd: 1100,
      expenses: [
        { expense_id: books.id, remove: true },
        { label: "Books", amount_usd: 20 },
      ],
    });
    expect(swapped.isError, wordsOf(swapped)).toBeFalsy();
    expect((await requestOf(c.member)).expenses).toHaveLength(4);
  });

  it("corrects one department's salary of a split request", async () => {
    const c = await company();
    const id = await inTwo(c);
    const { parts } = await requestOf(c.member);
    const research = parts.find((p) => p.departmentName === "Research")!;
    expect(
      wordsOf(
        await callTool(c.finance, "edit_pay_request_figures", {
          request_id: id,
          reason: "Agreed",
          salary_usd: 1,
        }),
      ),
    ).toMatch(/^salary_usd: /);
    await callTool(c.finance, "edit_pay_request_figures", {
      request_id: id,
      reason: "Agreed",
      part_salaries: [{ part_id: research.id, salary_usd: 450 }],
    });
    expect((await requestOf(c.member)).baseSalary).toBe(1050);
  });

  it("records the figures it is given, for finance and admins, and shows them", async () => {
    const c = await company();
    const id = await filed(c.member);
    for (const who of [c.lead, c.observer, c.member])
      expect(
        (
          await callTool(who, "record_payout_figures", {
            request_id: id,
            wise_fee: 1,
          })
        ).isError,
      ).toBe(true);
    await callTool(c.finance, "record_payout_figures", {
      request_id: id,
      amount_uzs: 12_000_000,
      amount_sgd: 8.29,
    });
    const second = await callTool(c.admin, "record_payout_figures", {
      request_id: id,
      wise_fee: 1.1,
      amount_uzs: null,
    });
    // What it wrote over is kept nowhere else.
    expect(wordsOf(second)).toContain("UZS: 12000000 before, nothing now.");
    expect(second.structuredContent).toMatchObject({
      amount_uzs: null,
      amount_sgd: 8.29,
      wise_fee: 1.1,
    });
    expect(await requestOf(c.member)).toMatchObject({
      amountUzs: null,
      amountSgdCents: 829,
      wiseFeeCents: 110,
    });
    // More than the column holds.
    expect(
      wordsOf(
        await callTool(c.finance, "record_payout_figures", {
          request_id: id,
          amount_uzs: 3_000_000_000,
        }),
      ),
    ).toMatch(/amount_uzs/);

    const sheet = await callTool(c.observer, "get_payout_sheet");
    expect(sheet.structuredContent).toMatchObject({
      totals: { amount_uzs: null, amount_sgd: 8.29, final_usd: 1000 },
      lines: [{ request_id: id, date: "2026-12-29", wise_fee: 1.1 }],
    });
    const csv = await callTool(c.observer, "get_payout_sheet", {
      format: "csv",
    });
    expect(body<{ csv: string }>(csv).csv.split("\r\n")).toEqual([
      "Date,Item,Amount (UZS),Amount (SGD),Source,Salary (USD),Bonus (USD),Penalty (USD),Wise Fee,Final Amount",
      expect.stringMatching(
        /^2026-12-29,Mira Member \(.*\),,8\.29,.*,1000,0,0,1\.10,1000$/,
      ),
    ]);
  });

  it("adds the month up without what is still with a lead", async () => {
    const c = await company();
    const id = await filed(c.member);
    await callTool(c.lead, "approve_pay_request", { request_id: id });
    await filed(c.lead);
    expect(
      (await callTool(c.admin, "get_payroll_stats")).structuredContent,
    ).toMatchObject({
      filed: 1,
      people: 6,
      outstanding: 5,
      this_month: { net_usd: 1000 },
      month_before: null,
      by_department: [{ department: "Research", net_usd: 1000 }],
      by_way_of_payment: [{ pay_by: "cash_uzbekistan", requests: 1 }],
    });
  });
});

describe("hourly pay", () => {
  async function asked() {
    const c = await company();
    new FakeFreshlog()
      .install()
      .rate(c.member.email!, 2000)
      .log(c.member.email!, { id: "a", minutes: 120 });
    const sent = await callTool(c.member, "submit_pay_request", {
      pay_by: "cash_uzbekistan",
    });
    const { request_id } = body<{ request_id: string }>(sent);
    await callTool(c.member, "request_hours_change", {
      request_id,
      note: "One is missing",
    });
    const change = await prisma.payrollHoursAdjustment.findFirstOrThrow();
    return { ...c, request_id, change_id: change.id };
  }

  it("is changed by the lead it waits for, never by the person or another lead", async () => {
    const c = await asked();
    const args = {
      change_id: c.change_id,
      approve: true,
      amount_usd: 20,
      reason: "It took place",
      not_in_freshlog: true,
    };
    expect(
      (await callTool(c.member, "decide_hours_change", args)).isError,
    ).toBe(true);
    for (const who of [c.otherLead, c.finance])
      await sameWords(who, "decide_hours_change", args, {
        ...args,
        change_id: NOT_THERE,
      });
    expect(
      body<{ you_can: string[] }>(
        await callTool(c.lead, "get_pay_request", {
          request_id: c.request_id,
        }),
      ).you_can,
    ).toContain("decide_hours_change");

    const twice = await callTool(c.lead, "decide_hours_change", {
      ...args,
      not_in_freshlog: undefined,
    });
    expect(wordsOf(twice)).toMatch(/Confirm this raise/);
    const open = await callTool(c.lead, "decide_hours_change", {
      ...args,
      amount_usd: undefined,
    });
    expect(wordsOf(open)).toMatch(/^amount_usd: Ask/);
    expect((await requestOf(c.member)).baseSalary).toBe(40);

    const decided = await callTool(c.lead, "decide_hours_change", args);
    expect(decided.structuredContent).toMatchObject({ salary_usd: 60 });
    expect(await requestOf(c.member)).toMatchObject({
      baseSalary: 60,
      status: "WITH_LEAD",
    });
  });

  it("stays as it was when the change is declined", async () => {
    const c = await asked();
    await callTool(c.lead, "decide_hours_change", {
      change_id: c.change_id,
      approve: false,
      reason: "Log it in Freshlog",
    });
    expect((await requestOf(c.member)).baseSalary).toBe(40);
    expect(await prisma.payrollHoursAdjustment.findFirst()).toMatchObject({
      status: "DECLINED",
    });
  });

  it("lists the mentors for reviewers, and the links for finance", async () => {
    const c = await company();
    const freshlog_email = "mira.elsewhere@test.invalid";
    const args = { person_id: c.member.id, freshlog_email };
    for (const who of [c.lead, c.admin, c.member])
      expect((await callTool(who, "link_freshlog_email", args)).isError).toBe(
        true,
      );
    const linked = await callTool(c.finance, "link_freshlog_email", args);
    expect(linked.structuredContent).toMatchObject({ freshlog_email });

    vi.stubEnv("FRESHLOG_URL", "https://freshlog.test");
    vi.stubEnv("FRESHLOG_API_SECRET", "test-secret");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          version: 1,
          generatedAt: DEC_WINDOW.toISOString(),
          mentors: [
            {
              email: freshlog_email,
              name: "Mira",
              centsPerHour: 2050,
              paidFrom: "2026-12-01",
              payableMinutes: 90,
              missedMinutes: 0,
            },
          ],
        }),
      ),
    );
    const list = await callTool(c.finance, "list_hourly_mentors");
    expect(list.structuredContent).toMatchObject({
      need_attention: 0,
      mentors: [
        {
          freshlog_email,
          rate_usd_per_hour: 20.5,
          account: { id: c.member.id },
        },
      ],
      linked_accounts: [{ id: c.member.id, freshlog_email }],
    });
    expect(
      (await callTool(c.observer, "list_hourly_mentors")).structuredContent,
    ).not.toHaveProperty("linked_accounts");

    await callTool(c.finance, "link_freshlog_email", {
      person_id: c.member.id,
      freshlog_email: null,
    });
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: c.member.id } }))
        .freshlogEmail,
    ).toBeNull();
    expect(
      wordsOf(
        await callTool(c.finance, "link_freshlog_email", {
          ...args,
          person_id: NOT_THERE,
        }),
      ),
    ).toMatch(/^person_id: /);
  });
});
