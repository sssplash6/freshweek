import * as z from "zod";

import {
  confirmPayments,
  declineSubmission,
  editSubmissionAsFinance,
  undoPayment,
} from "@/app/payroll/finance/actions";
import { linkFreshlogEmail } from "@/app/payroll/hours/actions";
import { decideHoursAdjustment } from "@/app/payroll/hoursActions";
import { setSheetFigures } from "@/app/payroll/sheet/actions";
import { approveAsLead, sendBackAsLead } from "@/app/payroll/team/actions";
import type { ToolContext } from "@/lib/mcp/context";
import {
  defineTool,
  done,
  fromActionState,
  id,
  NOT_FOUND,
  refused,
  unsure,
  type AnyTool,
  type ToolResult,
} from "@/lib/mcp/define";
import {
  asLead,
  changeToDecide,
  isRefusal,
  leads,
  payableByFinance,
  paysOrLeads,
  recordsFigures,
  requestFor,
  teamOf,
} from "@/lib/mcp/tools/payroll/desk";
import {
  CLOSED,
  dollarsAndCents,
  expenseFields,
  fromCents,
  isOpen,
  nameOf,
  prose,
  requestById,
  statusOf,
  toCents,
  wholeDollars,
  withChanges,
  type PayRequest,
} from "@/lib/mcp/tools/payroll/shared";
import { whatChanged, withLines } from "@/lib/mcp/tools/changes";
import { moneyOf } from "@/lib/mcp/tools/penalties/money";
import { alone, aloneAll } from "@/lib/mcp/turns";
import { MAX_ADJUSTMENT, signedMoney } from "@/lib/hoursPay";
import { COUNTABLE, periodKeyOf } from "@/lib/payrollPanel";
import {
  anyPartPaid,
  partAmount,
  payableDepartments,
} from "@/lib/payrollParts";
import { approvable, undoable } from "@/lib/payrollTeam";
import { PAYROLL_STATUS_LABEL, payrollPeriodLabel } from "@/lib/payrollTypes";
import { formatMoney } from "@/lib/penalties";
import { prisma } from "@/lib/prisma";

/** Deciding, correcting and paying other people's pay requests. */

const everybodys = () => true;

const monthOf = (s: PayRequest) =>
  payrollPeriodLabel(s.period.year, s.period.month);

const labelOf = (s: PayRequest) => `${nameOf(s.user)}'s ${monthOf(s)} request`;

const summaryOf = (s: PayRequest) => ({
  request_id: s.id,
  person: nameOf(s.user),
  month: periodKeyOf(s.period),
  ...statusOf(s),
  net_usd: s.netTotal,
});

const requestId = id(
  "The request, from list_pay_requests or get_team_pay_requests.",
);

/**
 * One tool at a time at a person's request: they may be rewriting it, or finance
 * paying it, while a lead decides. The words are about it as it was read inside.
 */
async function undisturbed(
  ctx: ToolContext,
  request_id: string,
  work: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const found = await prisma.payrollSubmission.findUnique({
    where: { id: request_id },
    select: { userId: true },
  });
  return found ? alone(ctx.user.id, moneyOf(found.userId), work) : work();
}

const NO_CHANGE = "There's no change with that id waiting for you to decide.";

const decideHoursChange = defineTool({
  name: "decide_hours_change",
  title: "Decide a change to an hours salary",
  description:
    "Approves or declines a change somebody asked for to the salary that came from their Freshlog hours. An approval adds amount_usd to the salary, redoes the invoice, prints the reason on it, and takes back the approval of that part; it can't be undone. For their department lead, or finance when there is none, never for one's own. Ask the person for the amount and the reason. They are notified.",
  group: "payroll",
  kind: "destructive",
  input: z
    .object({
      change_id: id("The change, from get_pay_request, under hours."),
      approve: z.boolean().describe("true to approve, false to decline."),
      amount_usd: z
        .number()
        .int()
        .min(-MAX_ADJUSTMENT)
        .max(MAX_ADJUSTMENT)
        .refine((n) => n !== 0, "Not zero.")
        .optional()
        .describe(
          "Whole USD to add, negative to take off: 40 or -15. The difference, not the new salary. Only with approve: true.",
        ),
      reason: prose(
        500,
        "Why. Printed on the invoice when approved, sent to them when declined.",
      ),
      not_in_freshlog: z
        .boolean()
        .optional()
        .describe(
          "A raise needs true: the person deciding confirms it is not for a session that is or will be in Freshlog, which would be paid twice.",
        ),
    })
    .strict(),
  available: paysOrLeads,
  run: async (ctx, given) => {
    if (!isOpen(ctx)) return refused(CLOSED);
    const change = await prisma.payrollHoursAdjustment.findUnique({
      where: { id: given.change_id },
      select: { submissionId: true },
    });
    if (!change) return refused(NO_CHANGE, "change_id");
    return undisturbed(ctx, change.submissionId, () =>
      decide(ctx, given, change.submissionId),
    );
  },
});

type Decision = {
  change_id: string;
  approve: boolean;
  amount_usd?: number;
  reason: string;
  not_in_freshlog?: boolean;
};

async function decide(
  ctx: ToolContext,
  { change_id, approve, amount_usd, reason, not_in_freshlog }: Decision,
  requestId: string,
): Promise<ToolResult> {
  const request = await requestById(requestId);
  const waiting = request && (await changeToDecide(ctx, request));
  if (!request || waiting?.id !== change_id)
    return refused(NO_CHANGE, "change_id");
  if (approve && amount_usd === undefined)
    return refused("Ask the person how much to change it by.", "amount_usd");
  if (!approve && amount_usd !== undefined)
    return refused("Leave it out when declining.", "amount_usd");
  return fromActionState(
    await decideHoursAdjustment(change_id, {
      approve,
      amount: amount_usd === undefined ? "" : String(amount_usd),
      note: reason,
      notInFreshlog: not_in_freshlog === true,
    }),
    async () => {
      const now = (await requestById(request.id)) ?? request;
      return done(
        approve
          ? `Changed by ${signedMoney(amount_usd!)}: ${labelOf(now)} is now ${formatMoney(now.netTotal)} net, not ${formatMoney(request.netTotal)}. The request itself still needs its usual approval.`
          : `Declined. ${labelOf(now)} stays at ${formatMoney(now.netTotal)} net.`,
        {
          ...summaryOf(now),
          salary_before_usd: request.baseSalary,
          salary_usd: now.baseSalary,
        },
      );
    },
  );
}

const approvePayRequest = defineTool({
  name: "approve_pay_request",
  title: "Approve a pay request",
  description:
    "For a department lead: approves a team member's pay request, or their own, as it was filed, and passes it on to finance for payment. For somebody paid by several departments it approves only the lead's part. It can't be taken back here. Notifies the person, finance and other leads, and emails finance the invoice. Read it with get_pay_request first.",
  group: "payroll",
  keywords: "salary wage",
  kind: "destructive",
  openWorld: true,
  input: z.object({ request_id: requestId }).strict(),
  available: leads,
  run: (ctx, { request_id }) =>
    undisturbed(ctx, request_id, async () => {
      const scope = await ctx.facts.approvesPayOf();
      const request = await requestFor(ctx, request_id, (who) =>
        scope.has(who),
      );
      if (isRefusal(request)) return request;
      const row = await asLead(ctx, request);
      if (request.status === "WITH_LEAD" && row && !approvable(row))
        return refused("Your part of it is already approved.");
      return fromActionState(await approveAsLead(request_id), async () => {
        const now = (await requestById(request_id)) ?? request;
        const left = now.parts
          .filter((part) => part.approvedAt === null)
          .map((part) => part.departmentName);
        return done(
          now.status === "WITH_LEAD"
            ? `Approved your part of ${labelOf(now)}. It still waits for the lead of ${left.join(" and ")}.`
            : `Approved. ${labelOf(now)}, ${formatMoney(now.netTotal)} net, is with finance.`,
          summaryOf(now),
        );
      });
    }),
});

const sendBackPayRequest = defineTool({
  name: "send_back_pay_request",
  title: "Send a pay request back",
  description:
    "For a department lead: sends a request that waits for their approval back to the person, with a note on what to fix. The whole request goes back, other departments' approvals included, and they have to send it again. Notifies and emails them, and tells the other leads.",
  group: "payroll",
  keywords: "return salary wage correct",
  kind: "destructive",
  openWorld: true,
  input: z
    .object({
      request_id: requestId,
      note: prose(1000, "What needs fixing. They read it word for word."),
    })
    .strict(),
  available: leads,
  run: (ctx, { request_id, note }) =>
    undisturbed(ctx, request_id, async () => {
      const scope = await ctx.facts.approvesPayOf();
      const request = await requestFor(ctx, request_id, (who) =>
        scope.has(who),
      );
      if (isRefusal(request)) return request;
      const row = await asLead(ctx, request);
      // The page has the button only while something of theirs is unapproved.
      if (request.status === "WITH_LEAD" && row && !approvable(row))
        return refused(
          "Your part of it is already approved. Finance can still send it back.",
        );
      return fromActionState(
        await sendBackAsLead(request_id, note),
        async () => {
          const now = (await requestById(request_id)) ?? request;
          return done(`Sent back: ${labelOf(now)}.`, {
            ...summaryOf(now),
            resubmit_by: now.resubmitDeadline,
          });
        },
      );
    }),
});

const declinePayRequest = defineTool({
  name: "decline_pay_request",
  title: "Decline a pay request",
  description:
    "For finance: returns an unpaid request to the person with a note on what to fix, and they have to send it again. Not while part of it is paid. Notifies and emails them, and tells the other finance reviewers.",
  group: "payroll",
  keywords: "reject refuse salary",
  kind: "destructive",
  openWorld: true,
  input: z
    .object({
      request_id: requestId,
      note: prose(1000, "What needs fixing. They read it word for word."),
    })
    .strict(),
  available: ({ facts }) => facts.isFinance,
  run: (ctx, { request_id, note }) =>
    undisturbed(ctx, request_id, async () => {
      const request = await requestFor(ctx, request_id, everybodys);
      if (isRefusal(request)) return request;
      return fromActionState(
        await declineSubmission(request_id, note),
        async () => {
          const now = (await requestById(request_id)) ?? request;
          return done(`Declined: ${labelOf(now)}.`, {
            ...summaryOf(now),
            resubmit_by: now.resubmitDeadline,
          });
        },
      );
    }),
});

const confirmPaymentsTool = defineTool({
  name: "confirm_payments",
  title: "Confirm payments",
  description:
    "Records that pay requests have been paid: it sends no money. Settles their fines and uses up their bonuses, then notifies and emails each person. For finance, and for department leads on approved requests of their people, never their own; a lead pays only their department's part. Each request goes through alone, so some can fail while others are paid: read failed. Finance can't take it back: only the person's department lead can, with undo_payment. Say who, for which month and how much, and confirm with the person first.",
  group: "payroll",
  keywords: "mark salary salaries as paid wage",
  kind: "destructive",
  openWorld: true,
  input: z
    .object({
      request_ids: z
        .array(requestId)
        .min(1)
        .max(100)
        .describe("The requests that were paid, 1 to 100."),
      even_without_lead_approval: z
        .boolean()
        .optional()
        .describe(
          "Finance only: true when they mean to pay requests that a department lead hasn't approved yet.",
        ),
    })
    .strict(),
  available: paysOrLeads,
  run: async (ctx, { request_ids, even_without_lead_approval }) => {
    if (!isOpen(ctx)) return refused(CLOSED);
    const finance = ctx.facts.isFinance;
    const team = await teamOf(ctx);
    const ids = [...new Set(request_ids)];
    const before = new Map<string, PayRequest>();
    for (const one of ids) {
      const request = await requestById(one);
      if (request && (finance || team.has(request.user.id)))
        before.set(one, request);
    }
    const people = [...before.values()].map((s) => moneyOf(s.user.id));
    return aloneAll(ctx.user.id, people, () =>
      pay(ctx, ids, before, even_without_lead_approval === true),
    );
  },
});

async function pay(
  ctx: ToolContext,
  ids: string[],
  asked: ReadonlyMap<string, PayRequest>,
  early: boolean,
): Promise<ToolResult> {
  // Read again now that nobody else's tool is at these people's money.
  const before = new Map<string, PayRequest>();
  for (const one of asked.keys()) {
    const request = await requestById(one);
    if (request) before.set(one, request);
  }
  const unapproved = [...before.values()].filter(
    (s) => s.status === "WITH_LEAD",
  );
  if (ctx.facts.isFinance && !early && unapproved.length > 0)
    return refused(
      `Nothing was paid. Not approved by the department lead yet: ${unapproved
        .map((s) => `${nameOf(s.user)} (${s.id})`)
        .join(
          ", ",
        )}. Leave them out, or send even_without_lead_approval: true if finance means to pay them anyway.`,
      "request_ids",
    );

  const result = await confirmPayments(ids);
  if (!result.ok) return refused(result.error);
  // An error nobody wrote for a reader can quote the database's own words.
  const said = (error: string) =>
    error.includes("\n") ? "Something went wrong. Check it first." : error;
  const failed = result.failed.map((one) => ({
    request_id: one.id,
    ...(asked.has(one.id) ? { person: one.name } : {}),
    why: asked.has(one.id) ? said(one.error) : NOT_FOUND,
  }));
  const failures = failed
    .map((one) => `${one.person ?? one.request_id}: ${one.why}`)
    .join("\n");
  if (result.paid === 0)
    // When it was the database that failed, the payment may have gone through.
    return result.failed.some((one) => one.error.includes("\n"))
      ? unsure(
          `This may not have been recorded. Look the request up before trying again.\n${failures}`,
        )
      : refused(`Nothing was paid.\n${failures}`);

  const missed = new Set(result.failed.map((one) => one.id));
  // Another lead may have paid their part at the same moment, on the website.
  const mine = new Set(
    (
      await prisma.payrollPart.findMany({
        where: {
          submissionId: { in: [...before.keys()] },
          paidById: ctx.user.id,
        },
        select: { id: true },
      })
    ).map((part) => part.id),
  );
  const paid = [];
  const each: string[] = [];
  for (const [one, was] of before) {
    if (missed.has(one)) continue;
    const now = (await requestById(one)) ?? was;
    const worth = (parts: PayRequest["parts"]) =>
      parts.reduce(
        (sum, part) => sum + partAmount(part, now.parts, now.netTotal),
        0,
      );
    const open = new Set(
      was.parts.filter((part) => part.paidAt === null).map((part) => part.id),
    );
    const settled = {
      ...summaryOf(now),
      paid_usd:
        now.parts.length > 0
          ? worth(
              now.parts.filter(
                (part) =>
                  part.paidAt !== null &&
                  open.has(part.id) &&
                  mine.has(part.id),
              ),
            )
          : now.netTotal,
      still_to_pay_usd: worth(now.parts.filter((part) => part.paidAt === null)),
    };
    paid.push(settled);
    each.push(
      `${nameOf(now.user)}, ${monthOf(now)}: ${formatMoney(settled.paid_usd)}${settled.still_to_pay_usd > 0 ? `, ${formatMoney(settled.still_to_pay_usd)} still to pay` : ""}`,
    );
  }
  const total = paid.reduce((sum, one) => sum + one.paid_usd, 0);
  return done(
    `Recorded ${result.paid} of ${ids.length} as paid, ${formatMoney(total)} in all.\n${each.join("\n")}${failures ? `\nNot paid:\n${failures}` : ""}\nIf one is wrong, only that person's department lead can take it back, with undo_payment.`,
    { paid, failed },
  );
}

const undoPaymentTool = defineTool({
  name: "undo_payment",
  title: "Undo a payment",
  description:
    "For a department lead: takes back a payment of one of their people that was confirmed by mistake. The request waits for payment again, its fines are owed again and its bonuses unused. No money moves. For somebody paid by several departments, a lead undoes their department's part, and a lead who is also finance undoes every part that was paid. The person and finance are notified.",
  group: "payroll",
  kind: "destructive",
  input: z.object({ request_id: requestId }).strict(),
  // The team page has the only button for it, for finance too.
  available: async (ctx) => (await teamOf(ctx)).size > 0,
  run: async (ctx, { request_id }) => {
    const team = await teamOf(ctx);
    const request = await requestFor(ctx, request_id, (who) => team.has(who));
    if (isRefusal(request)) return request;
    return alone(ctx.user.id, moneyOf(request.user.id), async () => {
      const was = (await requestById(request_id)) ?? request;
      const row = await asLead(ctx, was);
      if (!row || !undoable(row, ctx.user.id))
        return refused("None of it was paid by your department.");
      // The departments whose part this undoes; finance has all of them.
      const own = payableDepartments(
        ctx.user.id,
        await ctx.facts.leadsWithPowers(),
        was.user.id,
        was.user.memberships,
      );
      return fromActionState(await undoPayment(request_id), async () => {
        const now = (await requestById(request_id)) ?? was;
        const undone = was.parts.filter(
          (part) =>
            part.paidAt !== null &&
            (ctx.facts.isFinance || own.has(part.departmentId ?? "")) &&
            now.parts.some((one) => one.id === part.id && one.paidAt === null),
        );
        const what = undone.map(
          (part) =>
            `${part.departmentName} ${formatMoney(partAmount(part, was.parts, was.netTotal))}`,
        );
        return done(
          `Undone${what.length > 0 ? ` for ${what.join(" and ")}` : `, ${formatMoney(was.netTotal)}`}: ${labelOf(now)} waits for payment again. They and finance were notified.`,
          summaryOf(now),
        );
      });
    });
  },
});

const lineAmount = (what: string) =>
  z
    .object({
      line_id: id("The line, from get_pay_request."),
      amount_usd: wholeDollars("Its new amount, 0 to drop it."),
    })
    .strict()
    .describe(what);

const figuresInput = z
  .object({
    request_id: requestId,
    reason: prose(1000, "What changed and why. The person reads it."),
    salary_usd: wholeDollars(
      "New base salary, for a request without parts.",
    ).optional(),
    part_salaries: z
      .array(
        z
          .object({
            part_id: id("The part, from get_pay_request."),
            salary_usd: wholeDollars("That department's new salary."),
          })
          .strict()
          .describe("One department's salary."),
      )
      .max(50)
      .optional()
      .describe("For a request split by department, in place of salary_usd."),
    bonuses: z
      .array(lineAmount("One bonus line."))
      .max(200)
      .optional()
      .describe("Bonus lines to lower or drop."),
    fines: z
      .array(lineAmount("One fine line."))
      .max(200)
      .optional()
      .describe("Fine lines to change or drop."),
    expenses: z
      .array(z.object(expenseFields).strict().describe("One expense line."))
      .max(30)
      .optional()
      .describe("Expense lines to add, change or remove."),
  })
  .strict();

const editPayRequestFigures = defineTool({
  name: "edit_pay_request_figures",
  title: "Correct a pay request's figures",
  description:
    "For finance: corrects an unpaid request in place instead of declining it. Send only what changes. Bonuses can only go down, and lowering one lowers the bonus itself; 0 leaves it for a later month. A fine can't be more than is still owed; what is left stays owed. A salary from Freshlog hours can't be changed. Redoes the invoice, notifies and emails the person with the reason, and tells the other reviewers.",
  group: "payroll",
  kind: "destructive",
  openWorld: true,
  input: figuresInput,
  available: ({ facts }) => facts.isFinance,
  run: async (ctx, given) => {
    const found = await requestFor(ctx, given.request_id, everybodys);
    if (isRefusal(found)) return found;
    // The action takes the whole request, so the lines nobody spoke about have
    // to be the ones that stand when it is sent.
    return alone(ctx.user.id, moneyOf(found.user.id), async () =>
      correct((await requestById(found.id)) ?? found, given),
    );
  },
});

type Figures = z.output<typeof figuresInput>;

async function correct(
  request: PayRequest,
  given: Figures,
): Promise<ToolResult> {
  if (!payableByFinance(request))
    return refused(
      `Only a request that waits to be paid can be corrected. This one is ${PAYROLL_STATUS_LABEL[request.status].toLowerCase()}.`,
    );
  if (anyPartPaid(request.parts))
    return refused(
      "Part of it has already been paid, so its figures can't change now.",
    );
  const split = request.parts.length > 0;
  if (split && given.salary_usd !== undefined)
    return refused(
      "This request is split by department: send part_salaries.",
      "salary_usd",
    );
  if (!split && given.part_salaries !== undefined)
    return refused(
      "This request isn't split by department: send salary_usd.",
      "part_salaries",
    );

  // The action takes every line and reads one that is missing as dropped, so
  // what nobody spoke about goes along as it is.
  const all = (
    field: string,
    lines: readonly { id: string; amount: number }[],
    changes: readonly { id: string; amount: number }[],
  ) => {
    const next = new Map(changes.map((one) => [one.id, one.amount]));
    const known = changes.every((one) =>
      lines.some((line) => line.id === one.id),
    );
    if (!known || next.size !== changes.length)
      return refused(
        "Each line of this request at most once. get_pay_request has their ids.",
        field,
      );
    return lines.map((line) => ({
      id: line.id,
      amount: next.get(line.id) ?? line.amount,
    }));
  };
  const byLine = (
    changes: { line_id: string; amount_usd: number }[] | undefined,
  ) =>
    (changes ?? []).map((one) => ({
      id: one.line_id,
      amount: one.amount_usd,
    }));
  const bonusLines = all("bonuses", request.bonusLines, byLine(given.bonuses));
  if (!Array.isArray(bonusLines)) return bonusLines;
  const fineLines = all("fines", request.fineLines, byLine(given.fines));
  if (!Array.isArray(fineLines)) return fineLines;
  const salaries = all(
    "part_salaries",
    request.parts.map((part) => ({ id: part.id, amount: part.salary })),
    (given.part_salaries ?? []).map((one) => ({
      id: one.part_id,
      amount: one.salary_usd,
    })),
  );
  if (!Array.isArray(salaries)) return salaries;
  const expenses = withChanges(request.expenses, given.expenses ?? []);
  if ("error" in expenses) return refused(expenses.error, "expenses");

  return fromActionState(
    await editSubmissionAsFinance(given.request_id, {
      reason: given.reason,
      baseSalary: given.salary_usd ?? request.baseSalary,
      ...(split
        ? {
            partSalaries: salaries.map((one) => ({
              id: one.id,
              salary: one.amount,
            })),
          }
        : {}),
      expenses: expenses.lines.map((line) => ({
        id: line.id,
        label: line.label,
        amountCents: line.amountCents,
      })),
      bonusLines,
      fineLines,
    }),
    async () => {
      const now = (await requestById(given.request_id)) ?? request;
      return withLines(
        done(
          `Corrected: ${labelOf(now)} went from ${formatMoney(request.netTotal)} to ${formatMoney(now.netTotal)} net. They were notified.`,
          {
            ...summaryOf(now),
            salary_usd: now.baseSalary,
            bonuses_usd: now.bonusesTotal,
            fines_usd: now.finesTotal,
            expenses_usd: fromCents(now.expensesTotalCents),
          },
        ),
        whatChanged([
          ["Salary, USD", request.baseSalary, now.baseSalary],
          ["Bonuses, USD", request.bonusesTotal, now.bonusesTotal],
          ["Fines, USD", request.finesTotal, now.finesTotal],
          [
            "Expenses, USD",
            fromCents(request.expensesTotalCents),
            fromCents(now.expensesTotalCents),
          ],
        ]),
      );
    },
  );
}

/** The column is a 32-bit whole number. */
const MAX_UZS = 2_147_483_647;

const recordPayoutFigures = defineTool({
  name: "record_payout_figures",
  title: "Record what a payment came to",
  description:
    "For finance and payroll's admins: writes what a request came to in UZS and SGD and its Wise fee into the payout register. A record only: it pays nothing, changes no status and tells nobody. A figure left out stays; null clears it. The figures it wrote over are in the answer and nowhere else.",
  group: "payroll",
  keywords: "som sum exchange rate currency amount",
  // What it writes over is kept nowhere but in the answer.
  kind: "destructive",
  idempotent: true,
  input: z
    .object({
      request_id: requestId,
      amount_uzs: z
        .number()
        .int()
        .min(0)
        .max(MAX_UZS)
        .nullable()
        .optional()
        .describe("Whole som. null clears it."),
      amount_sgd: dollarsAndCents("", 1_000_000)
        .nullable()
        .optional()
        .describe("SGD, cents allowed. null clears it."),
      wise_fee: dollarsAndCents("", 1_000_000)
        .nullable()
        .optional()
        .describe("The Wise fee, cents allowed. null clears it."),
    })
    .strict(),
  available: recordsFigures,
  run: async (ctx, { request_id, amount_uzs, amount_sgd, wise_fee }) => {
    const request = await requestFor(ctx, request_id, everybodys);
    if (isRefusal(request)) return request;
    if (!COUNTABLE.includes(request.status))
      return refused("A lapsed request has no line in the register.");
    if ([amount_uzs, amount_sgd, wise_fee].every((one) => one === undefined))
      return refused("Send at least one of the three figures.");
    const cents = (value: number | null | undefined) =>
      typeof value === "number" ? String(toCents(value)) : value;
    const back = (value: number | null) =>
      value === null ? null : fromCents(value);
    const recorded = async () => {
      const row = await prisma.payrollSubmission.findUniqueOrThrow({
        where: { id: request_id },
        select: { amountUzs: true, amountSgdCents: true, wiseFeeCents: true },
      });
      return {
        amount_uzs: row.amountUzs,
        amount_sgd: back(row.amountSgdCents),
        wise_fee: back(row.wiseFeeCents),
      };
    };
    const was = await recorded();
    return fromActionState(
      await setSheetFigures(request_id, {
        amountUzs:
          typeof amount_uzs === "number" ? String(amount_uzs) : amount_uzs,
        amountSgdCents: cents(amount_sgd),
        wiseFeeCents: cents(wise_fee),
      }),
      async () => {
        const now = await recorded();
        return withLines(
          done(`Recorded for ${labelOf(request)}.`, { request_id, ...now }),
          whatChanged([
            ["UZS", was.amount_uzs, now.amount_uzs],
            ["SGD", was.amount_sgd, now.amount_sgd],
            ["Wise fee", was.wise_fee, now.wise_fee],
          ]),
        );
      },
    );
  },
});

const linkFreshlogEmailTool = defineTool({
  name: "link_freshlog_email",
  title: "Link a Freshlog email",
  description:
    "For finance: says under which Freshlog email somebody's hours are, when it isn't their sign-in email. It decides whose sessions become their salary. Only before they have been paid by the hour. null takes the link away. Nobody is told.",
  group: "payroll",
  // It decides whose sessions are paid to whom.
  kind: "destructive",
  idempotent: true,
  input: z
    .object({
      person_id: id("The person, from list_people."),
      freshlog_email: z
        .email()
        .max(254)
        .nullable()
        .describe("Their email in Freshlog, or null to use the sign-in one."),
    })
    .strict(),
  available: ({ facts }) => facts.isFinance,
  run: async (ctx, { person_id, freshlog_email }) => {
    if (!isOpen(ctx)) return refused(CLOSED);
    // Those the page's list offers: somebody without a department can't file.
    const person = await prisma.user.findFirst({
      where: { id: person_id, memberships: { some: {} } },
      select: { name: true, email: true, freshlogEmail: true },
    });
    if (!person) return refused(NOT_FOUND, "person_id");
    return fromActionState(
      await linkFreshlogEmail(person_id, freshlog_email ?? ""),
      async () => {
        const { freshlogEmail } = await prisma.user.findUniqueOrThrow({
          where: { id: person_id },
          select: { freshlogEmail: true },
        });
        return withLines(
          done(
            freshlogEmail
              ? `${nameOf(person)}'s hours are read under ${freshlogEmail}.`
              : `${nameOf(person)}'s hours are read under their sign-in email.`,
            { person_id, freshlog_email: freshlogEmail },
          ),
          whatChanged([["Linked email", person.freshlogEmail, freshlogEmail]]),
        );
      },
    );
  },
});

export const decisions: AnyTool[] = [
  decideHoursChange,
  approvePayRequest,
  sendBackPayRequest,
  confirmPaymentsTool,
  undoPaymentTool,
  declinePayRequest,
  editPayRequestFigures,
  recordPayoutFigures,
  linkFreshlogEmailTool,
];
