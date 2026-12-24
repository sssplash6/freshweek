import * as z from "zod";

import { submitPayroll } from "@/app/payroll/actions";
import type { ToolContext } from "@/lib/mcp/context";
import {
  defineTool,
  done,
  formOf,
  fromActionState,
  id,
  refused,
  siteUrl,
  type ToolResult,
} from "@/lib/mcp/define";
import {
  CLOSED,
  dollarsAndCents,
  expenseFields,
  fromCents,
  isOpen,
  lower,
  nameOf,
  payBy,
  payoutDetailsOnFile,
  prose,
  statusOf,
  toCents,
  wholeDollars,
  withChanges,
} from "@/lib/mcp/tools/payroll/shared";
import { withLines } from "@/lib/mcp/tools/changes";
import { moneyOf } from "@/lib/mcp/tools/penalties/money";
import { alone } from "@/lib/mcp/turns";
import { withUpload } from "@/lib/mcp/uploads";
import { formatTashkent } from "@/lib/payroll";
import { approvingLeadsFor } from "@/lib/payrollApproval";
import { loadMyPayroll } from "@/lib/payrollMine";
import { filesSplit, partAmount } from "@/lib/payrollParts";
import {
  computeNet,
  parsePaymentDetails,
  paymentFieldsFor,
  payrollPeriodLabel,
  PAYROLL_METHOD_LABEL,
  PAYROLL_METHODS_OFFERED,
  PAYROLL_STATUS_LABEL,
  validatePaymentDetails,
  type PayrollMethod,
} from "@/lib/payrollTypes";
import { formatMoney } from "@/lib/penalties";
import { prisma } from "@/lib/prisma";

/** Filing, editing and refiling one's own pay request: one form on the website, and one tool. */

export type MyPayroll = Awaited<ReturnType<typeof loadMyPayroll>>;

export const NO_DEPARTMENT =
  "Finish onboarding (join a department) before filing payroll.";

/** The person's payroll as the page loads it, once the page's own gate has let them in. */
export async function myPayroll(
  ctx: ToolContext,
): Promise<MyPayroll | { refusal: string }> {
  if (!isOpen(ctx)) return { refusal: CLOSED };
  if ((await ctx.facts.memberships()).length === 0)
    return { refusal: NO_DEPARTMENT };
  return loadMyPayroll(ctx.user, new Date());
}

export const requestLabel = (mine: MyPayroll) =>
  payrollPeriodLabel(mine.period.year, mine.period.month);

/** Whether a request that exists would be rewritten by a filing now, and may be. */
export const replaceable = (mine: MyPayroll) =>
  mine.canEdit ||
  (mine.canResubmit &&
    // Sent back while the month had no cutoff: the month closing is what ends it.
    (mine.current?.resubmitDeadline != null || mine.filingOpen));

/** Why nothing can be sent now, or null when something can. */
export function whyNot(mine: MyPayroll): string | null {
  const { current, blocking, hoursBlocked } = mine;
  if (hoursBlocked) return hoursBlocked;
  if (blocking)
    return `The ${payrollPeriodLabel(blocking.period.year, blocking.period.month)} request is still in review (${PAYROLL_STATUS_LABEL[blocking.status]}). A new one can be filed once it is paid.`;
  if (mine.canFileFresh || replaceable(mine)) return null;
  if (!current || mine.filingAgain)
    return mine.filingWindow === "BEFORE"
      ? `Filing opens ${formatTashkent(mine.period.filingOpensAt)}.`
      : "Filing has closed. There is no penalty: what is unpaid goes on next month's request.";
  if (current.status === "SUBMITTED" || current.status === "WITH_LEAD")
    return mine.filingOpen
      ? "Part of the request is already paid, so it can't be changed."
      : "Filing is closed, so the request stands as filed. The department lead or finance can send it back if something needs changing.";
  return `The request is ${PAYROLL_STATUS_LABEL[current.status].toLowerCase()}, so it can't be changed.`;
}

const source = z.enum(
  PAYROLL_METHODS_OFFERED.map(lower) as [
    Lowercase<PayrollMethod>,
    ...Lowercase<PayrollMethod>[],
  ],
);

const salaryOf = z
  .object({
    department_id: id("The department, from get_payroll_status."),
    salary_usd: wholeDollars("What it pays this month, 0 for nothing."),
  })
  .strict()
  .describe("One department and its salary.");

const input = z
  .object({
    replace_request_id: id(
      "The request this rewrites, from get_payroll_status. Required when this month's request exists and isn't paid. Leave out to file a new one.",
    ).optional(),
    salary_usd: wholeDollars(
      "Base salary, for somebody in one department. Required on a new request, unless it comes from Freshlog hours.",
    ).optional(),
    department_salaries: z
      .array(salaryOf)
      .min(1)
      .max(50)
      .optional()
      .describe(
        "For somebody in two or more departments, in place of salary_usd: a salary from each. On a new request, all of them.",
      ),
    extras_department_id: id(
      "For somebody in two or more departments: the one that bonuses, fines and expenses go with. Required on a new request.",
    ).optional(),
    hours_department_id: id(
      "For somebody in two or more departments and paid by the hour: the one that pays the Freshlog hours. Required on a new request.",
    ).optional(),
    pay_by: source
      .optional()
      .describe(
        "How to be paid. Left out, it stays as on the last request; required on a first one.",
      ),
    expenses: z
      .array(
        z
          .object({
            ...expenseFields,
            receipt_upload_id: id(
              "The upload_id of its receipt, from create_upload_link with purpose expense_receipt. It replaces one that is there.",
            ).optional(),
          })
          .strict()
          .describe("One expense line."),
      )
      .max(30)
      .optional()
      .describe(
        "Expense lines to add, change or remove, 15 on a request at most. Lines not named here stay as they are.",
      ),
  })
  .strict();

type Input = z.output<typeof input>;

/** The salaries as the form sends them, or what is wrong and with which argument. */
function salaries(
  mine: MyPayroll,
  given: Input,
): Record<string, string> | { wrong: string; field: string } {
  const { payDepartments, hoursPreview } = mine;
  const now = given.replace_request_id ? mine.current : null;
  const {
    salary_usd,
    department_salaries,
    extras_department_id,
    hours_department_id,
  } = given;
  const fromHours =
    "It is worked out from the Freshlog hours, so leave it out. If the hours are wrong, file first and then use request_hours_change.";

  if (!filesSplit(payDepartments)) {
    for (const field of [
      "department_salaries",
      "extras_department_id",
      "hours_department_id",
    ] as const)
      if (given[field] !== undefined)
        return {
          field,
          wrong: "Only for somebody paid by two or more departments.",
        };
    if (hoursPreview)
      return salary_usd === undefined
        ? {}
        : { field: "salary_usd", wrong: fromHours };
    // A request that was filed by the hour has no typed salary to keep.
    const salary = salary_usd ?? (now?.hoursPay ? undefined : now?.baseSalary);
    if (salary === undefined)
      return {
        field: "salary_usd",
        wrong: `Ask the person for this month's base salary${
          mine.latest && !mine.filingAgain
            ? `. Last time it was ${formatMoney(mine.latest.baseSalary)}`
            : ""
        }.`,
      };
    return { baseSalary: String(salary) };
  }

  const departments = payDepartments
    .map((d) => `${d.name} (${d.id})`)
    .join(", ");
  if (salary_usd !== undefined)
    return {
      field: "salary_usd",
      wrong: `This person is paid by more than one department. Send department_salaries: ${departments}.`,
    };
  const belongs = (one: string) => payDepartments.some((d) => d.id === one);
  const typed = new Map<string, number>();
  for (const { department_id, salary_usd: salary } of department_salaries ??
    []) {
    if (!belongs(department_id) || typed.has(department_id))
      return {
        field: "department_salaries",
        wrong: `Each of these once: ${departments}.`,
      };
    typed.set(department_id, salary);
  }

  const kept = (is: "carriesLedger" | "carriesHours") =>
    now?.parts.find((part) => part[is])?.departmentId ?? undefined;
  const hoursId = hoursPreview
    ? (hours_department_id ?? kept("carriesHours"))
    : undefined;
  if (hoursPreview && (hoursId === undefined || !belongs(hoursId)))
    return {
      field: "hours_department_id",
      wrong: `Ask which department pays the Freshlog hours: ${departments}.`,
    };
  if (!hoursPreview && hours_department_id !== undefined)
    return {
      field: "hours_department_id",
      wrong: "This person isn't paid by the hour, so leave it out.",
    };
  if (hoursId !== undefined && typed.has(hoursId))
    return { field: "department_salaries", wrong: fromHours };
  const extrasId = extras_department_id ?? kept("carriesLedger");
  if (extrasId === undefined || !belongs(extrasId))
    return {
      field: "extras_department_id",
      wrong: `Ask which department the bonuses, fines and expenses go with: ${departments}.`,
    };

  const parts: { departmentId: string; salary: string }[] = [];
  const missing: string[] = [];
  for (const { id: departmentId, name } of payDepartments) {
    if (departmentId === hoursId) {
      parts.push({ departmentId, salary: "0" });
      continue;
    }
    const was = now?.parts.find((part) => part.departmentId === departmentId);
    const salary =
      typed.get(departmentId) ?? (was?.carriesHours ? undefined : was?.salary);
    if (salary === undefined) missing.push(`${name} (${departmentId})`);
    else parts.push({ departmentId, salary: String(salary) });
  }
  if (missing.length > 0)
    return {
      field: "department_salaries",
      wrong: `Ask what these pay this month, 0 for nothing: ${missing.join(", ")}.`,
    };
  return {
    parts: JSON.stringify(parts),
    ledgerDepartmentId: extrasId,
    ...(hoursId === undefined ? {} : { hoursDepartmentId: hoursId }),
  };
}

/** Every receipt at once: when the request is refused, each upload is given back. */
function withReceipts(
  userId: string,
  uploads: readonly { at: number; uploadId: string }[],
  work: (files: Record<string, File>) => Promise<ToolResult>,
  files: Record<string, File> = {},
): Promise<ToolResult> {
  const [next, ...rest] = uploads;
  if (!next) return work(files);
  return withUpload(userId, next.uploadId, "expense_receipt", (file) =>
    withReceipts(userId, rest, work, {
      ...files,
      [`receipt_${next.at}`]: file,
    }),
  );
}

/** What stood before a filing, for the answer to say beside what stands now. */
type Before = {
  /** The request this one took the place of. */
  rewritten: MyPayroll["current"];
  /** The way of being paid whose details don't go along. */
  detailsLeft: PayrollMethod | null;
};

async function filed(
  mine: MyPayroll,
  userId: string,
  { rewritten, detailsLeft }: Before,
): Promise<ToolResult> {
  const now = await prisma.payrollSubmission.findFirstOrThrow({
    where: { userId, periodId: mine.period.id },
    orderBy: { filing: "desc" },
    select: {
      id: true,
      status: true,
      baseSalary: true,
      bonusesTotal: true,
      finesTotal: true,
      expensesTotalCents: true,
      netTotal: true,
      paymentMethod: true,
      parts: {
        orderBy: { position: "asc" },
        select: {
          departmentName: true,
          salary: true,
          carriesLedger: true,
          approvedAt: true,
          paidAt: true,
        },
      },
    },
  });
  const waitsFor = now.parts
    .filter((part) => part.approvedAt === null)
    .map((part) => part.departmentName);
  const leads = (await approvingLeadsFor(prisma, userId)).filter(
    (lead) =>
      now.parts.length === 0 ||
      lead.departments.some((name) => waitsFor.includes(name)),
  );
  const others = leads.filter((lead) => lead.id !== userId).map(nameOf);
  const own = others.length < leads.length;
  const next =
    now.status === "WITH_LEAD"
      ? `It waits for approval by ${[...others, ...(own ? ["you"] : [])].join(" and ")}. ${
          others.length > 0
            ? `${others.join(" and ")} ${others.length > 1 ? "were" : "was"} notified.`
            : "Nobody else was told."
        }${own ? " Your own part is approved with approve_pay_request." : ""} Finance hears of it after that.`
      : "It is with finance for payment, and they were notified.";
  const approvals = !rewritten
    ? []
    : rewritten.parts.length > 0
      ? rewritten.parts
          .filter((part) => part.approvedAt !== null)
          .map((part) => part.departmentName)
      : // One without parts is only with finance once a lead has approved it.
        rewritten.status === "SUBMITTED" && now.status === "WITH_LEAD"
        ? ["the whole request"]
        : [];
  const lines = [
    ...(rewritten
      ? [
          `It was ${formatMoney(rewritten.netTotal)} net before (${PAYROLL_STATUS_LABEL[rewritten.status].toLowerCase()}).`,
        ]
      : []),
    ...(approvals.length > 0
      ? [
          `The approval for ${approvals.join(" and ")} is lost and has to be given again.`,
        ]
      : []),
    ...(detailsLeft
      ? [
          `The payout details for ${PAYROLL_METHOD_LABEL[detailsLeft]} don't go along with this one. To be paid that way again, they are entered on the website.`,
        ]
      : []),
  ];
  return withLines(
    done(
      `Sent for ${requestLabel(mine)}: ${formatMoney(now.netTotal)} net. ${next}`,
      {
        request_id: now.id,
        ...statusOf(now),
        salary_usd: now.baseSalary,
        bonuses_usd: now.bonusesTotal,
        fines_usd: now.finesTotal,
        expenses_usd: fromCents(now.expensesTotalCents),
        net_usd: now.netTotal,
        ...payBy(now.paymentMethod),
        ...(now.parts.length > 0
          ? {
              parts: now.parts.map((part) => ({
                department: part.departmentName,
                amount_usd: partAmount(part, now.parts, now.netTotal),
                approved: part.approvedAt !== null,
              })),
            }
          : {}),
        url: siteUrl("/payroll"),
      },
    ),
    lines,
  );
}

export const submitPayRequest = defineTool({
  name: "submit_pay_request",
  title: "Send my pay request",
  description:
    "Files the signed-in person's pay request for the current month, or rewrites the one in replace_request_id. Outstanding bonuses and fines are pulled in by themselves: look at preview_pay_request first, and confirm the figures with the person. What is left out of a rewrite stays, but every approval is lost, hours changes too, and it waits again. Notifies and emails the invoice to the department lead, or to finance. Money goes to the payout details of the last request; those can only be seen and changed on the website, and a change of pay_by to a way that needs none doesn't take them along.",
  group: "payroll",
  keywords: "file submit payroll ask for salary wage",
  kind: "destructive",
  openWorld: true,
  input,
  available: () => true,
  // Finance corrects the same request, and pays it.
  run: (ctx, given) =>
    alone(ctx.user.id, moneyOf(ctx.user.id), () => send(ctx, given)),
});

async function send(ctx: ToolContext, given: Input): Promise<ToolResult> {
  const { user } = ctx;
  const mine = await myPayroll(ctx);
  if ("refusal" in mine) return refused(mine.refusal);

  const { current, latest } = mine;
  const rewrites = current && !mine.filingAgain ? current : null;
  // The website shows which of the two it is; here the action would decide it silently.
  if (given.replace_request_id === undefined && rewrites) {
    return refused(
      whyNot(mine) ??
        `There is already a ${requestLabel(mine)} request (${PAYROLL_STATUS_LABEL[rewrites.status]}, ${formatMoney(rewrites.netTotal)} net). To rewrite it, send replace_request_id: ${rewrites.id}.`,
    );
  }
  if (
    given.replace_request_id !== undefined &&
    given.replace_request_id !== rewrites?.id
  )
    return refused(
      "That isn't this month's request. get_payroll_status has its id, if there is one to rewrite.",
      "replace_request_id",
    );
  const not = whyNot(mine);
  if (not) return refused(not);

  const pay = salaries(mine, given);
  if ("wrong" in pay) return refused(pay.wrong, pay.field);

  const before = rewrites ?? latest;
  const wanted = given.pay_by?.toUpperCase() as PayrollMethod | undefined;
  const method = wanted ?? before?.paymentMethod;
  if (!method || !PAYROLL_METHODS_OFFERED.includes(method))
    return refused(
      "Ask how the person wants to be paid. get_payroll_status has the ways.",
      "pay_by",
    );
  // The form starts from these too. They go from the database to the action and nowhere else.
  const details = parsePaymentDetails(before?.paymentDetails);
  if (validatePaymentDetails(method, details) !== null)
    return refused(
      `${PAYROLL_METHOD_LABEL[method]} needs payout details that aren't on file, and those are never given here. Open ${siteUrl("/payroll")} and send the request there.`,
      "pay_by",
    );

  const merged = withChanges(rewrites?.expenses ?? [], given.expenses ?? []);
  if ("error" in merged) return refused(merged.error, "expenses");
  const { lines } = merged;

  return withReceipts(
    user.id,
    lines.flatMap(({ change }, at) =>
      change?.receipt_upload_id
        ? [{ at, uploadId: change.receipt_upload_id }]
        : [],
    ),
    async (receipts) =>
      fromActionState(
        await submitPayroll(
          formOf({
            ...pay,
            paymentMethod: method,
            ...Object.fromEntries(
              paymentFieldsFor(method).map((field) => [
                `detail_${field.key}`,
                details[field.key],
              ]),
            ),
            expenses: JSON.stringify(
              lines.map((line) => ({
                ...(line.id ? { id: line.id } : {}),
                label: line.label,
                amount: fromCents(line.amountCents).toFixed(2),
              })),
            ),
            ...receipts,
          }),
        ),
        () =>
          filed(mine, user.id, {
            rewritten: rewrites,
            detailsLeft:
              before &&
              payoutDetailsOnFile(method, before.paymentDetails) === null &&
              payoutDetailsOnFile(before.paymentMethod, before.paymentDetails)
                ? before.paymentMethod
                : null,
          }),
      ),
  );
}

/** What a filing with these figures would come to, worked out as the form does. */
export function netOf(
  mine: MyPayroll,
  typed: { salary_usd?: number; expenses_usd?: number },
) {
  const { snapshot, hoursPreview, current } = mine;
  if (!snapshot) return null;
  // With several departments the hours are one of them, and the rest are typed.
  const salary = hoursPreview
    ? hoursPreview.salary +
      (filesSplit(mine.payDepartments) ? (typed.salary_usd ?? 0) : 0)
    : typed.salary_usd;
  if (salary === undefined) return null;
  const kept = replaceable(mine) ? (current?.expensesTotalCents ?? 0) : 0;
  return computeNet({
    baseSalary: salary,
    bonusesTotal: snapshot.bonusesTotal,
    finesTotal: snapshot.finesTotal,
    expensesTotalCents:
      typed.expenses_usd === undefined ? kept : toCents(typed.expenses_usd),
  });
}

export const expensesTotal = dollarsAndCents(
  "All expenses together, USD, cents allowed. Left out, the ones on the current request.",
).optional();

export const changeNote = prose(
  1000,
  "What is wrong with the hours. Whoever decides reads it.",
);
