import * as z from "zod";

import { eventViews } from "@/app/payroll/_components/lineViews";
import { PART_VIEW_SELECT } from "@/app/payroll/_components/partViews";
import { formatDateTimeTz, toYmd } from "@/lib/dates";
import { lineCents } from "@/lib/hoursPay";
import { HOURS_VIEW_SELECT, hoursViewOf } from "@/lib/hoursViews";
import { withoutCards } from "@/lib/mcp/cards";
import type { ToolContext } from "@/lib/mcp/context";
import { NOT_FOUND, refused, siteUrl } from "@/lib/mcp/define";
import { canReadPayrollWhileClosed } from "@/lib/payroll";
import { anyPartPaid, partAmount } from "@/lib/payrollParts";
import {
  formatCents,
  isPayrollOpenFor,
  MAX_PAYROLL_AMOUNT,
  MAX_PAYROLL_EXPENSES,
  parsePaymentDetails,
  paymentFieldsFor,
  PAYROLL_METHOD_LABEL,
  PAYROLL_STATUS_LABEL,
  validatePaymentDetails,
  type PayrollMethod,
  type PayrollStatus,
} from "@/lib/payrollTypes";
import { PENALTY_LABEL } from "@/lib/penalties";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";

/**
 * What the payroll tools have in common.
 *
 * The rule over all of them: no payout detail in or out. `paymentDetails` is
 * read in one place here, `payoutDetailsOnFile`, which answers yes, no or not needed. The
 * invoice and the receipts hold them too, so those are only ever an address on
 * the website.
 */

export const CLOSED = "Payroll is closed right now.";

/** Whether this person may use payroll now, to file, decide or pay. */
export const isOpen = ({ user }: ToolContext) => isPayrollOpenFor(user.email);

/** The same for somebody who only reads all of payroll: that stays open while it is closed. */
export const isReadable = (ctx: ToolContext) =>
  isOpen(ctx) || canReadPayrollWhileClosed(ctx.user.email);

export const upkeep =
  "Like the page, it first lapses overdue resubmits and, once filing has opened, sends everybody that month's one reminder.";

/* ------------------------------------------------------------------ *
 * Arguments
 * ------------------------------------------------------------------ */

export const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export const month = z
  .string()
  .regex(MONTH, "Write the month as YYYY-MM.")
  .optional()
  .describe(
    "The month as YYYY-MM, from list_payroll_periods. Leave out for the current one.",
  );

/** Every page falls back to the current month for one it doesn't know. Here that would answer about the wrong month. */
export const noSuchMonth = () =>
  refused(
    "There is no payroll for that month. list_payroll_periods has the ones there are.",
    "month",
  );

/** Words a person writes, which everybody who handles the request will read. */
export const prose = (most: number, what: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(most)
    .refine(
      (text) => withoutCards(text) === text,
      "Leave out card and account numbers: payout details are only given on the website.",
    )
    .describe(what);

export const wholeDollars = (what: string) =>
  z
    .number()
    .int()
    .min(0)
    .max(MAX_PAYROLL_AMOUNT)
    .describe(`${what} Whole USD.`);

/** An amount with cents. 1.95 is not exact in binary, so it is compared after rounding. */
export const dollarsAndCents = (what: string, most = MAX_PAYROLL_AMOUNT) =>
  z
    .number()
    .min(0)
    .max(most)
    .refine(
      (n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-4,
      "Two decimals at most.",
    )
    .describe(what);

export const toCents = (amount: number) => Math.round(amount * 100);
export const fromCents = (cents: number) => cents / 100;

/* ------------------------------------------------------------------ *
 * Expense lines, which both the filer and finance change
 * ------------------------------------------------------------------ */

export const expenseFields = {
  expense_id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("The line to change. Leave out to add a new one."),
  label: prose(120, "What it was for. Required on a new line.").optional(),
  amount_usd: dollarsAndCents(
    "USD, cents allowed: 1.95. More than 0. Required on a new line.",
  )
    .refine((n) => n > 0, "More than 0. To drop a line, send remove: true.")
    .optional(),
  remove: z
    .boolean()
    .optional()
    .describe("true drops the line in expense_id, and its receipt with it."),
};

export type ExpenseChange = {
  expense_id?: string;
  label?: string;
  amount_usd?: number;
  remove?: boolean;
};

type Line<C> = {
  id: string | null;
  label: string;
  amountCents: number;
  /** The change that touched the line, for what else it carries. */
  change?: C;
};

const sameLabel = (a: string, b: string): boolean => {
  const plain = (label: string) =>
    label.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  return plain(a) === plain(b);
};

/**
 * The lines of a request with the changes on top. The actions take the whole
 * list and delete what is not in it, so the lines nobody spoke about go along.
 *
 * A new line that is there already, to the letter and the cent, is refused. An app
 * that heard nothing back sends the whole change again, and once the repeat guard
 * has forgotten the first one (repeat.ts) the same taxi would be paid twice. Two
 * alike in one call are two, since nobody sends half a call again.
 */
export function withChanges<C extends ExpenseChange>(
  current: readonly { id: string; label: string; amountCents: number }[],
  changes: readonly C[],
): { lines: Line<C>[] } | { error: string } {
  const lines = new Map<string, Line<C>>(
    current.map(({ id, label, amountCents }) => [
      id,
      { id, label, amountCents },
    ]),
  );
  const seen = new Set<string>();
  const added: Line<C>[] = [];
  for (const change of changes) {
    const { expense_id, label, amount_usd, remove } = change;
    if (expense_id === undefined) {
      if (remove) return { error: "remove needs the expense_id to drop." };
      if (label === undefined || amount_usd === undefined)
        return { error: "A new line needs a label and an amount_usd." };
      added.push({ id: null, label, amountCents: toCents(amount_usd), change });
      continue;
    }
    const line = lines.get(expense_id);
    if (seen.has(expense_id))
      return { error: `${expense_id} is in the list twice.` };
    seen.add(expense_id);
    if (!line) return { error: `${expense_id} is not a line of this request.` };
    if (remove) lines.delete(expense_id);
    else
      lines.set(expense_id, {
        ...line,
        label: label ?? line.label,
        amountCents:
          amount_usd === undefined ? line.amountCents : toCents(amount_usd),
        change,
      });
  }
  const twin = added.find((one) =>
    [...lines.values()].some(
      (line) =>
        line.amountCents === one.amountCents &&
        sameLabel(line.label, one.label),
    ),
  );
  if (twin)
    return {
      error: `There is already a line “${twin.label}” for ${formatCents(twin.amountCents)}, so nothing was changed or sent. If this is the same one, leave it out and send the rest. If the person means a second one, give it a label that tells them apart.`,
    };
  const all = [...lines.values(), ...added];
  if (all.length > MAX_PAYROLL_EXPENSES)
    return { error: `At most ${MAX_PAYROLL_EXPENSES} expense lines.` };
  return { lines: all };
}

/* ------------------------------------------------------------------ *
 * Reading a request
 * ------------------------------------------------------------------ */

export const lower = <T extends string>(value: T) =>
  value.toLowerCase() as Lowercase<T>;

/** Whether what a way of being paid needs is there; null for one that needs nothing. Never what it is. */
export function payoutDetailsOnFile(
  method: PayrollMethod,
  stored: unknown,
): boolean | null {
  if (paymentFieldsFor(method).length === 0) return null;
  return validatePaymentDetails(method, parsePaymentDetails(stored)) === null;
}

/** What every payroll page loads of a request, and the filer's seats, which say whose it is to decide. */
export const REQUEST_SELECT = {
  id: true,
  filing: true,
  status: true,
  baseSalary: true,
  bonusesTotal: true,
  finesTotal: true,
  expensesTotalCents: true,
  netTotal: true,
  paymentMethod: true,
  paymentDetails: true,
  submittedAt: true,
  lastSubmittedAt: true,
  resubmitDeadline: true,
  processedAt: true,
  periodId: true,
  period: { select: { year: true, month: true } },
  user: {
    select: {
      id: true,
      name: true,
      email: true,
      memberships: {
        select: {
          role: true,
          departmentId: true,
          department: { select: { name: true } },
        },
      },
    },
  },
  bonusLines: {
    orderBy: { awardedAt: "asc" },
    select: { id: true, amount: true, note: true, awardedAt: true },
  },
  fineLines: {
    orderBy: { issuedAt: "asc" },
    select: { id: true, amount: true, type: true, note: true, issuedAt: true },
  },
  expenses: {
    orderBy: { position: "asc" },
    select: {
      id: true,
      label: true,
      amountCents: true,
      receipt: { select: { id: true, filename: true } },
    },
  },
  events: {
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      fromStatus: true,
      toStatus: true,
      partAction: true,
      note: true,
      createdAt: true,
      actor: { select: { name: true, email: true } },
    },
  },
  parts: PART_VIEW_SELECT,
  ...HOURS_VIEW_SELECT,
} as const satisfies Prisma.PayrollSubmissionSelect;

export type PayRequest = Prisma.PayrollSubmissionGetPayload<{
  select: typeof REQUEST_SELECT;
}>;

/** A draft only exists while a filing is being written, so it is never one that can be asked for. */
export const requestById = (id: string): Promise<PayRequest | null> =>
  prisma.payrollSubmission.findFirst({
    where: { id, status: { not: "DRAFT" } },
    select: REQUEST_SELECT,
  });

/** Whose request `id` is, and nothing else: what a gate may know before it has decided. */
export async function filerOf(id: string): Promise<string | null> {
  const found = await prisma.payrollSubmission.findFirst({
    where: { id, status: { not: "DRAFT" } },
    select: { userId: true },
  });
  return found?.userId ?? null;
}

/**
 * Whether this person may open somebody's request, its invoice and its receipts:
 * their own, one of the people they approve, or everybody's.
 */
export async function mayOpen(
  { user, facts }: ToolContext,
  filerId: string,
): Promise<boolean> {
  return (
    filerId === user.id ||
    facts.seesAllPayroll ||
    (await facts.approvesPayOf()).has(filerId)
  );
}

export const notFound = (field = "request_id") => refused(NOT_FOUND, field);

export const nameOf = (person: { name: string | null; email: string | null }) =>
  person.name ?? person.email ?? "Someone";

type Money = {
  status: PayrollStatus;
  netTotal: number;
  paymentMethod: PayrollMethod;
  parts: { paidAt: Date | null }[];
};

export const statusOf = (s: Money) => ({
  status: lower(s.status),
  status_label:
    s.status !== "PROCESSED" && anyPartPaid(s.parts)
      ? "Partly paid"
      : PAYROLL_STATUS_LABEL[s.status],
});

export const payBy = (method: PayrollMethod) => ({
  pay_by: lower(method),
  pay_by_label: PAYROLL_METHOD_LABEL[method],
});

export const invoicePath = (requestId: string) =>
  `/payroll/submissions/${requestId}/pdf`;
export const receiptPath = (receiptId: string) =>
  `/payroll/receipts/${receiptId}`;

/** The bonuses and fines of a request, or of the ledger a filing would copy. */
export const ledgerLines = (from: {
  bonusLines: {
    id?: string;
    amount: number;
    note: string | null;
    awardedAt: Date;
  }[];
  fineLines: {
    id?: string;
    amount: number;
    type: keyof typeof PENALTY_LABEL;
    note: string | null;
    issuedAt: Date;
  }[];
}) => ({
  bonuses: from.bonusLines.map((line) => ({
    ...(line.id ? { line_id: line.id } : {}),
    amount_usd: line.amount,
    note: line.note,
    date: toYmd(line.awardedAt),
  })),
  fines: from.fineLines.map((line) => ({
    ...(line.id ? { line_id: line.id } : {}),
    amount_usd: line.amount,
    for: PENALTY_LABEL[line.type],
    note: line.note,
    date: toYmd(line.issuedAt),
  })),
});

type Hours = NonNullable<ReturnType<typeof hoursViewOf>>;

/** The Freshlog hours behind a salary. A flag is there only when it is true: a month is many sessions. */
export const hoursLines = (lines: Hours["lines"]) =>
  lines.map((line) => ({
    date: line.date,
    student: line.student,
    program: line.program,
    minutes: line.minutes,
    rate_usd_per_hour: fromCents(line.centsPerHour),
    ...(line.noShow ? { student_absent: true } : {}),
    ...(line.extra ? { extra_time: true } : {}),
    ...(line.disputed ? { disputed_by_student: true } : {}),
    ...(line.kind === "NEW" ? {} : { correction: lower(line.kind) }),
  }));

const hoursOf = (hours: Hours) => ({
  salary_from_hours_usd: hours.salary,
  minutes: hours.lines.reduce((sum, line) => sum + line.minutes, 0),
  exact_usd: fromCents(
    Math.round(hours.lines.reduce((sum, line) => sum + lineCents(line), 0)),
  ),
  sessions: hoursLines(hours.lines),
  changes: (hours.adjustments ?? []).map((one) => ({
    change_id: one.id,
    status: lower(one.status),
    asked_by: one.requestedBy,
    note: one.note,
    expected_salary_usd: one.expectedSalary,
    amount_usd: one.amount,
    decided_by: one.decidedBy,
    decision_note: one.decisionNote,
  })),
});

/** A request in full, as every page that opens one shows it, without where the money is sent. */
export function detailOf(s: PayRequest) {
  const hours = hoursViewOf(s);
  return {
    request_id: s.id,
    month: `${s.period.year}-${String(s.period.month).padStart(2, "0")}`,
    ...(s.filing > 1 ? { request_of_the_month: s.filing } : {}),
    person: { id: s.user.id, name: nameOf(s.user) },
    departments: s.user.memberships.map((seat) => seat.department.name),
    ...statusOf(s),
    salary_usd: s.baseSalary,
    bonuses_usd: s.bonusesTotal,
    fines_usd: s.finesTotal,
    expenses_usd: fromCents(s.expensesTotalCents),
    net_usd: s.netTotal,
    ...payBy(s.paymentMethod),
    payout_details_on_file: payoutDetailsOnFile(
      s.paymentMethod,
      s.paymentDetails,
    ),
    filed_at: s.submittedAt,
    last_sent_at: s.lastSubmittedAt,
    resubmit_by: s.status === "DECLINED" ? s.resubmitDeadline : null,
    paid_at: s.processedAt,
    ...ledgerLines(s),
    expenses: s.expenses.map((line) => ({
      expense_id: line.id,
      label: line.label,
      amount_usd: fromCents(line.amountCents),
      receipt: line.receipt && {
        receipt_id: line.receipt.id,
        filename: line.receipt.filename,
        url: siteUrl(receiptPath(line.receipt.id)),
      },
    })),
    ...(s.parts.length > 0
      ? {
          parts: s.parts.map((part) => ({
            part_id: part.id,
            department_id: part.departmentId,
            department: part.departmentName,
            salary_usd: part.salary,
            amount_usd: partAmount(part, s.parts, s.netTotal),
            has_bonuses_fines_and_expenses: part.carriesLedger,
            ...(part.carriesHours ? { salary_from_hours: true } : {}),
            approved: part.approvedAt !== null,
            paid_at: part.paidAt,
          })),
        }
      : {}),
    ...(hours ? { hours: hoursOf(hours) } : {}),
    history: eventViews(s.events, formatDateTimeTz).map((event) => ({
      what: event.label,
      by: event.actorName,
      at: event.dateLabel,
      note: event.note,
    })),
    invoice_url: siteUrl(invoicePath(s.id)),
  };
}
