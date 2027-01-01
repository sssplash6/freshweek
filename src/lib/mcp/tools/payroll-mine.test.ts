import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sendEmail, sendEmails } from "@/lib/email";
import { forgetHits } from "@/lib/mcp/limits";
import { keepUpload } from "@/lib/mcp/uploads";
import { prisma } from "@/lib/prisma";
import { aPerson, anEmail, callTool, wordsOf } from "@/test/mcp";
import { DEC_WINDOW, FakeFreshlog, makeDepartment, seat } from "@/test/payroll";
import type { User } from "@/generated/prisma/client";

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
vi.mock("@/lib/email", () => ({
  sendEmail: vi.fn(async () => true),
  sendEmails: vi.fn(async () => true),
}));
// December as an ordinary month, whatever month is held open by hand.
vi.mock("@/lib/payrollTypes", async (original) => ({
  ...(await original<typeof import("@/lib/payrollTypes")>()),
  PAYROLL_HELD_OPEN: null,
  isHeldOpenPeriod: () => false,
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DEC_WINDOW);
  vi.stubEnv("FRESHLOG_URL", "");
  vi.stubEnv("FRESHLOG_API_SECRET", "");
  forgetHits();
  vi.mocked(sendEmail).mockClear();
  vi.mocked(sendEmails).mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const NOT_THERE = "cmnothing0000000000000000";
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
]);

/** A member and the lead who approves them. */
async function team() {
  const department = await makeDepartment("Research");
  const lead = await aPerson({
    name: "Lena Lead",
    role: "LEAD",
    departmentId: department.id,
  });
  const member = await aPerson({
    name: "Mira Member",
    departmentId: department.id,
  });
  return { department, lead, member };
}

/** The upload_id of a picture somebody has dropped at a link of theirs. */
async function dropped(user: User, label: string): Promise<string> {
  const { structuredContent } = await callTool(user, "create_upload_link", {
    purpose: "expense_receipt",
    label,
  });
  const { upload_id } = structuredContent as { upload_id: string };
  const file = new Blob([PNG], { type: "image/png" });
  expect(await keepUpload(user.id, upload_id, file)).toEqual({ ok: true });
  return upload_id;
}

const cash = { pay_by: "cash_uzbekistan" };
const mine = (user: User) =>
  prisma.payrollSubmission.findFirstOrThrow({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    include: {
      expenses: { orderBy: { position: "asc" }, include: { receipt: true } },
      parts: { orderBy: { position: "asc" } },
    },
  });

describe("get_payroll_status", () => {
  it("says what can be done now, and how each way of being paid stands", async () => {
    const { member } = await team();
    const status = await callTool(member, "get_payroll_status");
    expect(status.structuredContent).toMatchObject({
      month: "2026-12",
      filing: { state: "open", held_open: false },
      request: null,
      can_file_new: true,
      can_rewrite: false,
      why_not: null,
      paid_by_the_hour: false,
      pay_departments: [{ name: "Research" }],
      one_salary_per_department: false,
    });
    const ways = (
      status.structuredContent as {
        ways_to_be_paid: { pay_by: string; details_on_file: boolean | null }[];
      }
    ).ways_to_be_paid;
    expect(ways.find((w) => w.pay_by === "cash_uzbekistan")).toMatchObject({
      details_on_file: null,
    });
    expect(ways.find((w) => w.pay_by === "payme")).toMatchObject({
      details_on_file: false,
    });
  });

  it("gives the reason when nothing can be sent", async () => {
    const { member } = await team();
    vi.setSystemTime(new Date("2026-12-10T07:00:00Z"));
    expect(
      (await callTool(member, "get_payroll_status")).structuredContent,
    ).toMatchObject({
      can_file_new: false,
      why_not: expect.stringMatching(/^Filing opens /),
    });
    const before = await callTool(member, "submit_pay_request", {
      salary_usd: 100,
      ...cash,
    });
    expect(before.isError).toBe(true);
    expect(await prisma.payrollSubmission.count()).toBe(0);
  });

  it("is for somebody with a department", async () => {
    const alone = await prisma.user.create({
      data: { email: anEmail(), name: "Alone", approvedAt: DEC_WINDOW },
    });
    const status = await callTool(alone, "get_payroll_status");
    expect(status.isError).toBe(true);
    expect(wordsOf(status)).toMatch(/join a department/);
  });
});

describe("submit_pay_request", () => {
  it("files the salary, the expenses with a receipt and what the ledger holds", async () => {
    const { lead, member } = await team();
    await prisma.bonus.create({ data: { userId: member.id, amount: 50 } });
    await prisma.penalty.create({ data: { userId: member.id, amount: 20 } });
    const receipt_upload_id = await dropped(member, "The taxi receipt");

    const preview = await callTool(member, "preview_pay_request", {
      salary_usd: 1000,
      expenses_usd: 1.95,
    });
    expect(preview.structuredContent).toMatchObject({
      bonuses_usd: 50,
      fines_usd: 20,
      net_usd: 1032,
      hours: null,
    });

    const sent = await callTool(member, "submit_pay_request", {
      salary_usd: 1000,
      ...cash,
      expenses: [{ label: "Taxi", amount_usd: 1.95, receipt_upload_id }],
    });
    expect(wordsOf(sent)).toMatch(/approval by Lena Lead/);
    const filed = await mine(member);
    expect(sent.structuredContent).toMatchObject({
      request_id: filed.id,
      status: "with_lead",
      net_usd: 1032,
    });
    expect(filed).toMatchObject({
      status: "WITH_LEAD",
      baseSalary: 1000,
      bonusesTotal: 50,
      finesTotal: 20,
      expensesTotalCents: 195,
    });
    expect(filed.expenses[0].receipt?.size).toBe(PNG.length);
    expect(
      await prisma.notification.count({ where: { userId: lead.id } }),
    ).toBeGreaterThan(0);
    expect(
      vi.mocked(sendEmail).mock.calls.length +
        vi.mocked(sendEmails).mock.calls.length,
    ).toBeGreaterThan(0);
  });

  it("asks for a salary and a way to be paid rather than filing without", async () => {
    const { member } = await team();
    const bare = await callTool(member, "submit_pay_request", { ...cash });
    expect(wordsOf(bare)).toMatch(/^salary_usd: Ask/);
    const how = await callTool(member, "submit_pay_request", {
      salary_usd: 100,
    });
    expect(wordsOf(how)).toMatch(/^pay_by: Ask/);
    expect(await prisma.payrollSubmission.count()).toBe(0);
  });

  it("sends somebody without payout details to the website", async () => {
    const { member } = await team();
    const refused = await callTool(member, "submit_pay_request", {
      salary_usd: 100,
      pay_by: "bank_transfer",
    });
    expect(refused.isError).toBe(true);
    expect(wordsOf(refused)).toContain("/payroll");
    expect(await prisma.payrollSubmission.count()).toBe(0);
  });

  it("rewrites a request only when told which, and keeps what isn't named", async () => {
    const { member } = await team();
    await callTool(member, "submit_pay_request", {
      salary_usd: 1000,
      ...cash,
      expenses: [
        { label: "Taxi", amount_usd: 10 },
        { label: "Books", amount_usd: 20.5 },
      ],
    });
    const first = await mine(member);

    const again = await callTool(member, "submit_pay_request", {
      salary_usd: 900,
      ...cash,
    });
    expect(again.isError).toBe(true);
    expect(wordsOf(again)).toContain(first.id);
    expect((await mine(member)).baseSalary).toBe(1000);

    // The same expenses sent along once more, as an app rewriting it may do.
    const twice = await callTool(member, "submit_pay_request", {
      replace_request_id: first.id,
      expenses: [{ label: "Taxi", amount_usd: 10 }],
    });
    expect(wordsOf(twice)).toMatch(/^expenses: There is already a line/);
    expect((await mine(member)).expensesTotalCents).toBe(3050);

    const [taxi, books] = first.expenses;
    const edited = await callTool(member, "submit_pay_request", {
      replace_request_id: first.id,
      expenses: [{ expense_id: taxi.id, amount_usd: 12 }],
    });
    expect(edited.isError).toBeFalsy();
    const now = await mine(member);
    expect(now).toMatchObject({
      id: first.id,
      baseSalary: 1000,
      paymentMethod: "CASH_UZBEKISTAN",
      expensesTotalCents: 3250,
    });
    expect(now.expenses.map((e) => [e.id, e.label])).toEqual([
      [taxi.id, "Taxi"],
      [books.id, "Books"],
    ]);

    await callTool(member, "submit_pay_request", {
      replace_request_id: first.id,
      expenses: [{ expense_id: books.id, remove: true }],
    });
    expect((await mine(member)).expenses.map((e) => e.label)).toEqual(["Taxi"]);
  });

  it("says what the request was, and that its approval is lost", async () => {
    const { member, lead } = await team();
    await callTool(member, "submit_pay_request", { salary_usd: 1000, ...cash });
    const { id } = await mine(member);
    await callTool(lead, "approve_pay_request", { request_id: id });
    const edited = await callTool(member, "submit_pay_request", {
      replace_request_id: id,
      salary_usd: 1200,
    });
    const words = wordsOf(edited);
    expect(words).toContain("$1,200 net");
    expect(words).toContain("It was $1,000 net before");
    expect(words).toContain("The approval for the whole request is lost");
    expect(words).toContain("Lena Lead was notified");
  });

  it("claims to have told nobody when it waits for the person's own approval", async () => {
    const { lead } = await team();
    const words = wordsOf(
      await callTool(lead, "submit_pay_request", { salary_usd: 1000, ...cash }),
    );
    expect(words).toContain(
      "It waits for approval by you. Nobody else was told.",
    );
    expect(words).toContain("approve_pay_request");
    expect(
      await prisma.notification.count({
        where: { message: { contains: "Needs your approval" } },
      }),
    ).toBe(0);
  });

  it("says that payout details don't go along to a way that needs none", async () => {
    const { member } = await team();
    await callTool(member, "submit_pay_request", { salary_usd: 700, ...cash });
    const { id } = await mine(member);
    await prisma.payrollSubmission.update({
      where: { id },
      data: {
        paymentMethod: "PAYME",
        paymentDetails: { cardNumber: "8600 1234 5678 9012" },
      },
    });
    const words = wordsOf(
      await callTool(member, "submit_pay_request", {
        replace_request_id: id,
        ...cash,
      }),
    );
    expect(words).toMatch(/payout details for .* don't go along/);
    expect(words).not.toMatch(/8600|9012/);
  });

  it("keeps the payout details on file when it rewrites", async () => {
    const { member } = await team();
    await callTool(member, "submit_pay_request", { salary_usd: 700, ...cash });
    const details = { cardNumber: "8600 1234 5678 9012" };
    const { id } = await mine(member);
    await prisma.payrollSubmission.update({
      where: { id },
      data: { paymentMethod: "PAYME", paymentDetails: details },
    });
    const edited = await callTool(member, "submit_pay_request", {
      replace_request_id: id,
      salary_usd: 750,
    });
    expect(edited.isError).toBeFalsy();
    expect(await mine(member)).toMatchObject({
      baseSalary: 750,
      paymentMethod: "PAYME",
      paymentDetails: details,
    });
  });

  it("does not touch somebody else's request or say it exists", async () => {
    const { member, department } = await team();
    const other = await aPerson({ departmentId: department.id });
    await callTool(other, "submit_pay_request", { salary_usd: 800, ...cash });
    const theirs = await mine(other);
    const [taken, missing] = [
      await callTool(member, "submit_pay_request", {
        replace_request_id: theirs.id,
        salary_usd: 1,
        ...cash,
      }),
      await callTool(member, "submit_pay_request", {
        replace_request_id: NOT_THERE,
        salary_usd: 1,
        ...cash,
      }),
    ];
    expect(taken.isError).toBe(true);
    expect(wordsOf(taken)).toBe(wordsOf(missing));
    expect((await mine(other)).baseSalary).toBe(800);
  });

  it("gives the receipt back when the request is refused", async () => {
    const { member } = await team();
    const receipt_upload_id = await dropped(member, "The taxi receipt");
    // More fines than pay: the action itself refuses, after the file was taken.
    await prisma.penalty.create({ data: { userId: member.id, amount: 500 } });
    const args = {
      salary_usd: 100,
      ...cash,
      expenses: [{ label: "Taxi", amount_usd: 5, receipt_upload_id }],
    };
    expect((await callTool(member, "submit_pay_request", args)).isError).toBe(
      true,
    );
    const sent = await callTool(member, "submit_pay_request", {
      ...args,
      salary_usd: 1000,
    });
    expect(wordsOf(sent)).toMatch(/^Sent/);
  });

  it("takes a salary from each department, and keeps the ones not named", async () => {
    const { department, member } = await team();
    const second = await makeDepartment("Admissions");
    await aPerson({ role: "LEAD", departmentId: second.id });
    await seat(member.id, second.id);

    const one = await callTool(member, "submit_pay_request", {
      salary_usd: 1000,
      ...cash,
    });
    expect(wordsOf(one)).toMatch(/department_salaries/);
    const half = await callTool(member, "submit_pay_request", {
      department_salaries: [{ department_id: department.id, salary_usd: 400 }],
      extras_department_id: department.id,
      ...cash,
    });
    expect(wordsOf(half)).toContain("Admissions");
    expect(await prisma.payrollSubmission.count()).toBe(0);

    await callTool(member, "submit_pay_request", {
      department_salaries: [
        { department_id: department.id, salary_usd: 400 },
        { department_id: second.id, salary_usd: 600 },
      ],
      extras_department_id: department.id,
      ...cash,
    });
    const filed = await mine(member);
    expect(filed.baseSalary).toBe(1000);

    const edited = await callTool(member, "submit_pay_request", {
      replace_request_id: filed.id,
      department_salaries: [{ department_id: second.id, salary_usd: 500 }],
    });
    expect(edited.isError).toBeFalsy();
    const now = await mine(member);
    expect(
      now.parts
        .map((p) => [p.departmentName, p.salary, p.carriesLedger])
        .sort(),
    ).toEqual([
      ["Admissions", 500, false],
      ["Research", 400, true],
    ]);
  });

  it("is not for a connection that may only look", async () => {
    const { member } = await team();
    const sent = await callTool(
      member,
      "submit_pay_request",
      { salary_usd: 100, ...cash },
      { write: false },
    );
    expect(sent.isError).toBe(true);
    expect(await prisma.payrollSubmission.count()).toBe(0);
  });
});

describe("somebody paid by the hour", () => {
  let freshlog: FakeFreshlog;
  async function mentor() {
    const people = await team();
    const { member } = people;
    freshlog = new FakeFreshlog().install();
    freshlog
      .rate(member.email!, 2000)
      .log(member.email!, { id: "a", minutes: 120, student: "Student A" })
      .miss(member.email!, { id: "b", minutes: 60, student: "Student B" });
    return people;
  }

  it("has a salary nobody types, and hours to look at", async () => {
    const { member } = await mentor();
    const live = await callTool(member, "get_my_live_hours");
    expect(live.structuredContent).toMatchObject({
      month: "2026-12",
      minutes: 120,
      earned_usd: 40,
      missed_minutes: 60,
      next_request: { salary_usd: 40 },
    });
    const typed = await callTool(member, "submit_pay_request", {
      salary_usd: 900,
      ...cash,
    });
    expect(wordsOf(typed)).toMatch(/^salary_usd: It is worked out/);
    await callTool(member, "submit_pay_request", { ...cash });
    expect(await mine(member)).toMatchObject({
      baseSalary: 40,
      hoursPay: true,
    });
  });

  it("can ask for a change once, on this month's own request", async () => {
    const { member, lead, department } = await mentor();
    await callTool(member, "submit_pay_request", { ...cash });
    const { id } = await mine(member);
    const args = { note: "One on the 5th is missing", expected_salary_usd: 60 };
    const other = await aPerson({ departmentId: department.id });
    const [theirs, none] = [
      await callTool(other, "request_hours_change", {
        ...args,
        request_id: id,
      }),
      await callTool(other, "request_hours_change", {
        ...args,
        request_id: NOT_THERE,
      }),
    ];
    expect(theirs.isError).toBe(true);
    expect(wordsOf(theirs)).toBe(wordsOf(none));

    const asked = await callTool(member, "request_hours_change", {
      ...args,
      request_id: id,
    });
    expect(wordsOf(asked)).toMatch(/^Asked/);
    expect(await prisma.payrollHoursAdjustment.findFirst()).toMatchObject({
      note: args.note,
      expectedSalary: 60,
      status: "PENDING",
    });
    expect(
      await prisma.notification.count({
        where: { userId: lead.id, message: { contains: args.note } },
      }),
    ).toBe(1);
    const again = await callTool(member, "request_hours_change", {
      note: "And another",
      request_id: id,
    });
    expect(again.isError).toBe(true);
  });

  it("never falls back to a typed salary when Freshlog is down", async () => {
    const { member } = await mentor();
    await callTool(member, "submit_pay_request", { ...cash });
    const { id } = await mine(member);
    vi.spyOn(console, "error").mockImplementation(() => {});
    freshlog.down = true;
    expect((await callTool(member, "get_my_live_hours")).isError).toBe(true);
    const sent = await callTool(member, "submit_pay_request", {
      replace_request_id: id,
      salary_usd: 5000,
    });
    expect(wordsOf(sent)).toMatch(/can't reach Freshlog/);
    expect(await mine(member)).toMatchObject({ id, baseSalary: 40 });
  });

  it("isn't everybody", async () => {
    const { department } = await mentor();
    const other = await aPerson({ departmentId: department.id });
    const live = await callTool(other, "get_my_live_hours");
    expect(wordsOf(live)).toMatch(/isn't paid by Freshlog hours/);
  });
});

describe("looking at one's own requests", () => {
  it("opens one's own, with why it was sent back, and nobody else's", async () => {
    const { member, lead, department } = await team();
    const colleague = await aPerson({ departmentId: department.id });
    await callTool(member, "submit_pay_request", { salary_usd: 640, ...cash });
    const { id } = await mine(member);
    await callTool(lead, "send_back_pay_request", {
      request_id: id,
      note: "Add the taxi",
    });

    const own = await callTool(member, "get_my_pay_request");
    expect(own.structuredContent).toMatchObject({
      request_id: id,
      month: "2026-12",
      status: "declined",
      salary_usd: 640,
    });
    expect(wordsOf(own)).toContain("Add the taxi");
    expect(
      (await callTool(member, "get_payroll_status")).structuredContent,
    ).toMatchObject({
      can_rewrite: true,
      request: { sent_back_because: "Add the taxi" },
    });

    // The lead approves it, but it is not their own.
    for (const other of [colleague, lead]) {
      const [theirs, none] = [
        await callTool(other, "get_my_pay_request", { request_id: id }),
        await callTool(other, "get_my_pay_request", { request_id: NOT_THERE }),
      ];
      expect(theirs.isError).toBe(true);
      expect(wordsOf(theirs)).toBe(wordsOf(none));
    }
    expect(
      (await callTool(colleague, "list_my_pay_requests")).structuredContent,
    ).toMatchObject({ requests: [], total: 0 });
    expect(
      (await callTool(member, "list_my_pay_requests")).structuredContent,
    ).toMatchObject({ requests: [{ request_id: id, net_usd: 640 }], total: 1 });
  });

  it("lists the months, the current one marked", async () => {
    const { member } = await team();
    expect(
      (await callTool(member, "list_payroll_periods")).structuredContent,
    ).toMatchObject({
      months: [{ month: "2026-12", current: true, filing: "open" }],
    });
  });

  it("gives the address of an invoice or a receipt to those who may open it", async () => {
    const { member, lead, department } = await team();
    await callTool(member, "submit_pay_request", {
      salary_usd: 640,
      ...cash,
      expenses: [{ label: "Taxi", amount_usd: 5 }],
    });
    const filed = await mine(member);
    const receipt = await prisma.payrollReceipt.create({
      data: {
        expenseId: filed.expenses[0].id,
        filename: "taxi.png",
        mimeType: "image/png",
        size: 1,
        bytes: PNG,
      },
    });
    const colleague = await aPerson({ departmentId: department.id });
    const otherLead = await aPerson({ role: "LEAD" });
    for (const [kind, id] of [
      ["invoice", filed.id],
      ["receipt", receipt.id],
    ]) {
      for (const who of [member, lead]) {
        const given = await callTool(who, "get_payroll_document", { kind, id });
        expect(wordsOf(given)).toContain(id);
        expect(given.content.every((part) => part.type === "text")).toBe(true);
      }
      for (const who of [colleague, otherLead]) {
        const theirs = await callTool(who, "get_payroll_document", {
          kind,
          id,
        });
        const none = await callTool(who, "get_payroll_document", {
          kind,
          id: NOT_THERE,
        });
        expect(theirs.isError).toBe(true);
        expect(wordsOf(theirs)).toBe(wordsOf(none));
      }
    }
  });
});
