import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetHits } from "@/lib/mcp/limits";
import { TOOLS } from "@/lib/mcp/tools";
import { payrollMine } from "@/lib/mcp/tools/payroll-mine";
import { payrollReview } from "@/lib/mcp/tools/payroll-review";
import {
  parsePaymentDetails,
  paymentFieldsFor,
  PAYROLL_METHODS,
  PAYROLL_METHODS_OFFERED,
  validatePaymentDetails,
  type PaymentFieldKey,
} from "@/lib/payrollTypes";
import { prisma } from "@/lib/prisma";
import { aPerson, callTool } from "@/test/mcp";
import { DEC_WINDOW, FakeFreshlog, makeDepartment } from "@/test/payroll";
import type { User } from "@/generated/prisma/client";

/**
 * No payroll tool says where anybody's money goes: not to them, not to finance,
 * not when it refuses. Every payout field there is gets a value nothing else
 * has, every tool is called as everybody who can reach it, and the values are
 * looked for in what came back and in what was kept.
 */

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
vi.mock("@/lib/email", () => ({
  sendEmail: vi.fn(async () => true),
  sendEmails: vi.fn(async () => true),
}));
vi.mock("@/lib/payrollTypes", async (original) => ({
  ...(await original<typeof import("@/lib/payrollTypes")>()),
  PAYROLL_HELD_OPEN: null,
  isHeldOpenPeriod: () => false,
}));

/** Every key of the payout form. The type makes a new one fail to compile here. */
const DETAILS: Record<PaymentFieldKey, string> = {
  wiseEmail: "zorblax.quimby@wispmail.qoph",
  cardHolder: "ZORBLAX QUIMBERLY",
  cardNumber: "8600 4931 2277 6158",
  phone: "+998 71 838 47 29",
  accountHolder: "Vexmoor Tradleigh",
  bankName: "Krimzonne Fjordbank",
  accountNumber: "GB29KRMZ60161331926819",
  bankCode: "KRMZ-00917",
  swift: "KRMZUZ22",
  bankAddress: "14 Pelthram Wharf, Oswick",
  paymentReference: "REF-QJX-58213",
  otherDetails: "Ask for Blennith, Dunmarrow kiosk",
};

/** What one column holds, for a request whose money goes there. */
const SEEDED: Record<string, "details" | "document"> = {
  "PayrollSubmission.paymentDetails": "details",
  "PayrollPdf.bytes": "document",
  "PayrollReceipt.bytes": "document",
};

/**
 * The columns of payroll that say nothing of where money goes. A new column is
 * on neither list, so this file fails until somebody has decided which it is.
 */
const HARMLESS = {
  PayrollPeriod:
    "id year month startsAt endsAt filingOpensAt filingClosesAt remindAt reminderSentAt createdAt",
  PayrollSubmission:
    "id userId periodId status baseSalary bonusesTotal finesTotal expensesTotalCents netTotal paymentMethod amountUzs amountSgdCents wiseFeeCents submittedAt lastSubmittedAt resubmitDeadline graceDayUsed fineBatchId processedAt createdAt updatedAt hoursPay hoursSalary filing",
  PayrollBonusLine: "id submissionId bonusId amount note awardedAt",
  PayrollFineLine: "id submissionId penaltyId amount type note issuedAt",
  PayrollExpense: "id submissionId label amountCents position",
  PayrollPart:
    "id submissionId departmentId departmentName salary carriesLedger carriesHours position approvedAt approvedById paidAt paidById",
  PayrollReceipt: "id expenseId filename mimeType size createdAt",
  PayrollPdf: "id submissionId updatedAt",
  PayrollEvent:
    "id submissionId actorId fromStatus toStatus note partAction createdAt",
  PayrollHoursLine:
    "id submissionId sessionId sessionDate loggedAt minutes centsPerHour student program noShow extra disputed kind position",
  // Where somebody would first think to put "their" card: every column a person has.
  User: "id name email emailVerified image createdAt requestedDepartmentId approvedAt approvedById workPhone telegramUsername birthday linkedin instagram avatar freshlogEmail aiAccess",
  PayrollHoursAdjustment:
    "id submissionId requestedById note expectedSalary status amount decisionNote decidedById decidedAt createdAt",
};

/** Columns elsewhere that are named like a payout field and are not one. */
const ONLY_SOUNDS_LIKE_IT = [
  "Account.provider",
  "Account.providerAccountId",
  "Bonus.payrollSubmissionId",
  "User.workPhone",
];

/** Every column of every model, relations left out, read from the schema itself. */
function columns(): { model: string; column: string }[] {
  const schema = readFileSync("prisma/schema.prisma", "utf8");
  const models = [...schema.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)];
  const names = new Set(models.map(([, name]) => name));
  return models.flatMap(([, model, body]) =>
    body.split("\n").flatMap((line) => {
      const [, column, type] = /^\s+(\w+)\s+(\w+)/.exec(line) ?? [];
      return column && !names.has(type) ? [{ model, column }] : [];
    }),
  );
}

describe("the payout fields there are", () => {
  it("are all seeded below, whatever the schema gains", () => {
    const harmless = new Set(
      Object.entries(HARMLESS).flatMap(([model, names]) =>
        names.split(" ").map((column) => `${model}.${column}`),
      ),
    );
    const all = columns();
    expect(all.length).toBeGreaterThan(100);
    const payroll = all
      .filter(({ model }) => model.startsWith("Payroll") || model === "User")
      .map(({ model, column }) => `${model}.${column}`);
    expect(payroll.filter((name) => !harmless.has(name)).sort()).toEqual(
      Object.keys(SEEDED).sort(),
    );

    const elsewhere = all
      .filter(
        ({ model, column }) =>
          !model.startsWith("Payroll") &&
          /iban|swift|bic\b|card|wallet|bank|holder|payout|payment|payroll|routing|account|provider$|wise|payme|pay_?to|requisite|beneficiary|crypto|usdt|uzcard|humo|click|paypal|phone|remit/i.test(
            column,
          ),
      )
      .map(({ model, column }) => `${model}.${column}`);
    expect(elsewhere.sort()).toEqual(ONLY_SOUNDS_LIKE_IT);
  });

  it("have a value for every way of being paid", () => {
    expect(parsePaymentDetails(DETAILS)).toEqual(DETAILS);
    for (const method of PAYROLL_METHODS) {
      expect(validatePaymentDetails(method, DETAILS)).toBeNull();
      for (const { key } of paymentFieldsFor(method))
        expect(DETAILS).toHaveProperty(key);
    }
  });
});

/** Every run of `length` characters in `text`. */
const runs = (text: string, length: number) =>
  Array.from({ length: Math.max(0, text.length - length + 1) }, (_, at) =>
    text.slice(at, at + length),
  );

/**
 * The values and what somebody might shorten them to: any five characters in a
 * row of a word or of a number written without its spaces, and the four at
 * either end of whatever has a digit in it, as in "ending 6158".
 */
const TRACES = [
  ...new Set(
    Object.values(DETAILS).flatMap((value) => {
      const digits = value.replace(/\D/g, "");
      const words = value.split(/[^A-Za-z0-9]+/);
      const codes = [...words.filter((word) => /\d/.test(word)), digits];
      return [
        value,
        ...words.filter((word) => word.length === 4),
        ...[...words, digits].flatMap((word) => runs(word, 5)),
        ...codes
          .filter((code) => code.length >= 8)
          .flatMap((code) => [code.slice(0, 4), code.slice(-4)]),
      ].map((part) => part.toLowerCase());
    }),
  ),
];

const DOCUMENT = `%PDF-1.7 ${Object.values(DETAILS).join(" | ")}`;

/** Which traces are in `words`, once ids, hashes and times are out of it: those hold any digits there are. */
function tracesIn(words: string): string[] {
  const plain = words
    .replace(/\bc[a-z0-9]{20,}\b/g, "")
    .replace(/\b[0-9a-f]{64}\b/g, "")
    .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "")
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+(Z|\+05:00)/g, "")
    .toLowerCase();
  const encoded = Buffer.from(DOCUMENT).toString("base64").toLowerCase();
  return [
    ...TRACES.filter((part) => plain.includes(part)),
    ...(plain.includes(encoded.slice(16, 60)) ? ["the document"] : []),
  ];
}

const FINANCE = "finance@test.invalid";
const ADMIN = "admin@test.invalid";
const OBSERVER = "observer@test.invalid";
const NOT_THERE = "cmnothing0000000000000000";
const NOTHING = [{}];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DEC_WINDOW);
  vi.stubEnv("PAYROLL_FINANCE_EMAILS", FINANCE);
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PAYROLL_OBSERVER_EMAILS", OBSERVER);
  forgetHits();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function company() {
  const research = await makeDepartment("Research");
  const other = await makeDepartment("Admissions");
  const people = {
    self: await aPerson({ name: "Mira", departmentId: research.id }),
    lead: await aPerson({
      name: "Lena",
      role: "LEAD",
      departmentId: research.id,
    }),
    finance: await aPerson({
      name: "Fay",
      email: FINANCE,
      departmentId: other.id,
    }),
    admin: await aPerson({
      name: "Ada",
      email: ADMIN,
      departmentId: other.id,
    }),
    observer: await aPerson({
      name: "Olga",
      email: OBSERVER,
      departmentId: other.id,
    }),
    "another lead": await aPerson({
      name: "Otto",
      role: "LEAD",
      departmentId: other.id,
    }),
    colleague: await aPerson({ name: "Cleo", departmentId: research.id }),
  };
  const email = people.self.email!;
  const freshlog = new FakeFreshlog()
    .install()
    .rate(email, 6000)
    .log(email, { id: "a", minutes: 600 });
  const hours = globalThis.fetch;
  vi.stubGlobal("fetch", async (address: URL | string) =>
    String(address).includes("/mentors")
      ? Response.json({
          version: 1,
          generatedAt: DEC_WINDOW.toISOString(),
          mentors: [
            {
              email,
              name: "Mira",
              centsPerHour: 6000,
              paidFrom: "2026-12-01",
              payableMinutes: 600,
              missedMinutes: 0,
            },
          ],
        })
      : hours(address),
  );
  return { people, freshlog };
}

const money = {
  paymentDetails: DETAILS,
  pdf: {
    create: { bytes: new TextEncoder().encode(DOCUMENT) },
  },
} as const;

/** This month's request and last month's, with every payout column filled. */
async function seeded(self: User, method: (typeof PAYROLL_METHODS)[number]) {
  await prisma.payrollSubmission.deleteMany();
  // Past the time in which the same call is answered with the first one's result.
  vi.setSystemTime(Date.now() + 100_000);
  forgetHits();
  const sent = await callTool(self, "submit_pay_request", {
    pay_by: "cash_uzbekistan",
    expenses: [{ label: "Taxi", amount_usd: 5 }],
  });
  const { request_id: id } = sent.structuredContent as { request_id: string };
  await prisma.payrollPdf.deleteMany();
  const current = await prisma.payrollSubmission.update({
    where: { id },
    data: { ...money, paymentMethod: method },
    include: { expenses: true },
  });
  const [expense] = current.expenses;
  const receipt = await prisma.payrollReceipt.create({
    data: {
      expenseId: expense.id,
      filename: "taxi.pdf",
      mimeType: "application/pdf",
      size: DOCUMENT.length,
      bytes: new TextEncoder().encode(DOCUMENT),
    },
  });
  const november = {
    year: 2026,
    month: 11,
    startsAt: DEC_WINDOW,
    endsAt: DEC_WINDOW,
    filingOpensAt: DEC_WINDOW,
    filingClosesAt: DEC_WINDOW,
    remindAt: DEC_WINDOW,
    reminderSentAt: DEC_WINDOW,
  };
  const past = await prisma.payrollSubmission.create({
    data: {
      ...money,
      user: { connect: { id: self.id } },
      period: {
        connectOrCreate: {
          where: { year_month: { year: 2026, month: 11 } },
          create: november,
        },
      },
      status: "PROCESSED",
      baseSalary: 700,
      netTotal: 700,
      paymentMethod: "VARIOUS",
      submittedAt: DEC_WINDOW,
      processedAt: DEC_WINDOW,
    },
  });
  const change = await prisma.payrollHoursAdjustment.create({
    data: { submissionId: id, requestedById: self.id, note: "One is missing" },
  });
  return { id, past: past.id, receipt: receipt.id, change: change.id, expense };
}

type World = Awaited<ReturnType<typeof seeded>> & { colleague: User };

/** What each tool is asked: first what works for whoever may, then what is refused. */
const ASKED: Record<
  string,
  (world: World) => readonly Record<string, unknown>[]
> = {
  get_payroll_status: () => NOTHING,
  preview_pay_request: () => [{}, { expenses_usd: 12 }, { salary_usd: -1 }],
  submit_pay_request: ({ id }) => [
    { replace_request_id: id },
    ...PAYROLL_METHODS_OFFERED.map((method) => ({
      replace_request_id: id,
      pay_by: method.toLowerCase(),
    })),
    { salary_usd: 1 },
    { replace_request_id: NOT_THERE },
  ],
  get_my_pay_request: ({ id, past }) => [
    {},
    { request_id: id },
    { request_id: past },
    { request_id: NOT_THERE },
  ],
  list_my_pay_requests: () => NOTHING,
  request_hours_change: ({ id, past }) => [
    { request_id: id, note: "Another" },
    { request_id: past, note: "Another" },
  ],
  get_my_live_hours: () => [{}, { month: "2020-01" }],
  list_payroll_periods: () => NOTHING,
  get_payroll_document: ({ id, receipt }) => [
    { kind: "invoice", id },
    { kind: "receipt", id: receipt },
    { kind: "receipt", id },
  ],
  get_team_pay_requests: () => [{}, { month: "2026-11" }, { month: "2020-01" }],
  list_pay_requests: () => [
    {},
    { month: "2026-11" },
    { search: DETAILS.bankName },
    { month: "2020-01" },
  ],
  get_pay_request: ({ id, past }) => [
    { request_id: id },
    { request_id: past },
    { request_id: NOT_THERE },
  ],
  list_not_filed: () => [{}, { month: "2026-11" }],
  get_payout_sheet: () => [{}, { format: "csv" }, { month: "2026-11" }],
  get_payroll_stats: () => [{}, { month: "2026-11" }],
  list_hourly_mentors: () => NOTHING,
  decide_hours_change: ({ change }) => [
    { change_id: change, approve: true, reason: "Yes", amount_usd: 5 },
    { change_id: change, approve: false, reason: "No" },
  ],
  approve_pay_request: ({ id, past }) => [
    { request_id: id },
    { request_id: past },
  ],
  send_back_pay_request: ({ id }) => [
    { request_id: id, note: "Fix it" },
    { request_id: NOT_THERE, note: "Fix it" },
  ],
  confirm_payments: ({ id, past }) => [
    { request_ids: [id] },
    { request_ids: [id, past, NOT_THERE], even_without_lead_approval: true },
  ],
  undo_payment: ({ id, past }) => [{ request_id: id }, { request_id: past }],
  decline_pay_request: ({ id, past }) => [
    { request_id: id, note: "Fix it" },
    { request_id: past, note: "Fix it" },
  ],
  edit_pay_request_figures: ({ id, past, expense }) => [
    {
      request_id: id,
      reason: "Receipt",
      expenses: [{ expense_id: expense.id, amount_usd: 9 }],
    },
    { request_id: past, reason: "Receipt", salary_usd: 1 },
  ],
  record_payout_figures: ({ id }) => [
    { request_id: id, amount_sgd: 8.25 },
    { request_id: id },
  ],
  link_freshlog_email: ({ id, colleague }) => [
    { person_id: colleague.id, freshlog_email: "cleo@test.invalid" },
    { person_id: id, freshlog_email: null },
  ],
};

/** What has to have happened first, for the tools that need more than a request that was filed. */
const FIRST: Record<string, (world: World, lead: User) => Promise<unknown>> = {
  request_hours_change: () => prisma.payrollHoursAdjustment.deleteMany(),
  approve_pay_request: () => prisma.payrollHoursAdjustment.deleteMany(),
  confirm_payments: async () => {
    await prisma.payrollHoursAdjustment.deleteMany();
    await prisma.payrollSubmission.updateMany({
      where: { status: "WITH_LEAD" },
      data: { status: "SUBMITTED" },
    });
  },
  undo_payment: async (world, lead) => {
    await FIRST.confirm_payments(world, lead);
    await callTool(lead, "confirm_payments", {
      request_ids: [world.id],
    });
  },
};

describe("payout details", () => {
  it("would be found if they were there", () => {
    expect(tracesIn(JSON.stringify(DETAILS)).length).toBeGreaterThan(20);
    for (const words of [
      "card ending 6158",
      "to the Fjordbank",
      "account ••6819",
      "SWIFT ends in UZ22",
      "Krimz…",
      Buffer.from(DOCUMENT).toString("base64"),
    ])
      expect(tracesIn(words), words).not.toEqual([]);
    expect(tracesIn("Paid by bank transfer, $1,000 net.")).toEqual([]);
  });

  it("are in no answer of any payroll tool, for anybody, and in nothing that is kept", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { people } = await company();
    const tools = [...payrollMine, ...payrollReview];
    expect(Object.keys(ASKED).sort()).toEqual(tools.map((t) => t.name).sort());

    const worked = new Set<string>();
    const refused = new Set<string>();
    const kept = new Set<string>();
    for (const [role, user] of Object.entries(people)) {
      for (const tool of tools) {
        // A change leaves another world behind it; reads can share one.
        if (tool.kind !== "read" || tool === tools[0]) {
          await seeded(people.self, "BANK_TRANSFER");
        }
        const found = await prisma.payrollSubmission.findFirstOrThrow({
          where: { period: { month: 12 } },
          include: {
            expenses: { include: { receipt: true } },
            hoursAdjustments: true,
          },
        });
        const past = await prisma.payrollSubmission.findFirstOrThrow({
          where: { period: { month: 11 } },
        });
        const world: World = {
          id: found.id,
          past: past.id,
          receipt: found.expenses[0].receipt!.id,
          change: found.hoursAdjustments[0]?.id ?? NOT_THERE,
          expense: found.expenses[0],
          colleague: people.colleague,
        };
        await FIRST[tool.name]?.(world, people.lead);
        for (const args of ASKED[tool.name](world)) {
          forgetHits();
          const answer = await callTool(user, tool, args);
          (answer.isError ? refused : worked).add(tool.name);
          expect(
            tracesIn(JSON.stringify(answer)),
            `${tool.name} as ${role} with ${JSON.stringify(args)}`,
          ).toEqual([]);
          // What is kept for an identical call goes when the next one is made.
          for (const one of await prisma.mcpAnswer.findMany()) {
            if (one.answer) kept.add(tool.name);
            expect(tracesIn(JSON.stringify(one)), tool.name).toEqual([]);
          }
          expect(answer.content.every((part) => part.type === "text")).toBe(
            true,
          );
        }
      }
    }
    // Otherwise a tool that only ever refused would pass.
    expect([...worked].sort()).toEqual(tools.map((t) => t.name).sort());
    expect(refused.size).toBeGreaterThan(tools.length / 2);

    const calls = await prisma.mcpCall.findMany();
    expect(calls.length).toBeGreaterThan(100);
    expect(calls.filter((call) => call.outcome === "ERROR")).toEqual([]);
    for (const call of calls)
      expect(tracesIn(JSON.stringify(call))).toEqual([]);
    expect(kept.size).toBeGreaterThan(5);
  }, 300_000);

  it("are in nothing any other tool looks up, the dashboard's reminder of them included", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { people } = await company();
    const { id } = await seeded(people.self, "BANK_TRANSFER");
    // Unusable, so the dashboard asks for them.
    await prisma.payrollSubmission.update({
      where: { id },
      data: { paymentDetails: { ...DETAILS, accountNumber: "" } },
    });
    const dashboard = await callTool(people.self, "get_dashboard");
    expect(JSON.stringify(dashboard)).toContain("not on file");
    for (const [role, user] of Object.entries(people))
      for (const tool of TOOLS.filter((one) => one.kind === "read")) {
        forgetHits();
        expect(
          tracesIn(JSON.stringify(await callTool(user, tool))),
          `${tool.name} as ${role}`,
        ).toEqual([]);
      }
  }, 120_000);

  it("are in no reason for a refusal, for any way of being paid", async () => {
    const { people } = await company();
    for (const method of PAYROLL_METHODS_OFFERED) {
      const { id } = await seeded(people.self, method);
      for (const { key } of paymentFieldsFor(method)) {
        // One field spoiled at a time, so that the check names it.
        await prisma.payrollSubmission.update({
          where: { id },
          data: { paymentDetails: { ...DETAILS, [key]: "Fjordbank" } },
        });
        for (const [tool, args] of [
          ["submit_pay_request", { replace_request_id: id }],
          ["get_payroll_status", {}],
          ["get_my_pay_request", {}],
        ] as const) {
          forgetHits();
          expect(
            tracesIn(JSON.stringify(await callTool(people.self, tool, args))),
            `${tool} with a bad ${key}`,
          ).toEqual([]);
        }
      }
    }
  }, 120_000);

  it("are taken by no payroll tool", async () => {
    const { people } = await company();
    const { id } = await seeded(people.self, "BANK_TRANSFER");
    const before = await prisma.payrollSubmission.findMany();
    for (const extra of [
      { payment_details: DETAILS },
      ...Object.entries(DETAILS).map(([key, value]) => ({ [key]: value })),
    ]) {
      forgetHits();
      const answer = await callTool(people.self, "submit_pay_request", {
        replace_request_id: id,
        ...extra,
      });
      expect(answer.isError).toBe(true);
      expect(tracesIn(JSON.stringify(answer))).toEqual([]);
    }
    const card = await callTool(people.self, "submit_pay_request", {
      replace_request_id: id,
      expenses: [{ label: `To ${DETAILS.cardNumber}`, amount_usd: 1 }],
    });
    expect(card.isError).toBe(true);
    expect(tracesIn(JSON.stringify(card))).toEqual([]);
    expect(await prisma.payrollSubmission.findMany()).toEqual(before);
  });
});
