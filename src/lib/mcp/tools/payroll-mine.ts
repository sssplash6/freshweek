import * as z from "zod";

import { requestHoursAdjustment } from "@/app/payroll/hoursActions";
import {
  data,
  defineTool,
  fromActionState,
  id,
  link,
  pageOf,
  paging,
  refused,
  siteUrl,
  type AnyTool,
} from "@/lib/mcp/define";
import {
  CLOSED,
  detailOf,
  fromCents,
  hoursLines,
  invoicePath,
  isOpen,
  isReadable,
  ledgerLines,
  lower,
  mayOpen,
  MONTH,
  notFound,
  payBy,
  payoutDetailsOnFile,
  receiptPath,
  filerOf,
  requestById,
  statusOf,
  upkeep,
  wholeDollars,
} from "@/lib/mcp/tools/payroll/shared";
import {
  changeNote,
  expensesTotal,
  myPayroll,
  netOf,
  replaceable,
  requestLabel,
  submitPayRequest,
  whyNot,
} from "@/lib/mcp/tools/payroll/submit";
import { liveHoursForUserId } from "@/lib/hoursLive";
import {
  ensureCurrentPeriod,
  expireLapsedSubmissions,
  filingWindowState,
} from "@/lib/payroll";
import { periodKeyOf } from "@/lib/payrollPanel";
import { filesSplit } from "@/lib/payrollParts";
import {
  isHeldOpenPeriod,
  paymentFieldsFor,
  payrollPeriodLabel,
  PAYROLL_METHODS_OFFERED,
} from "@/lib/payrollTypes";
import { prisma } from "@/lib/prisma";
import { monthKeys, monthView } from "@/shared/hours-live/view";

/** The signed-in person's own pay requests. Never payment details, in or out. */

const everyone = () => true;
const nothing = z.object({}).strict();

const getPayrollStatus = defineTool({
  name: "get_payroll_status",
  title: "Where my pay stands",
  description: `Start here for the signed-in person's own pay: this month's request and what can be done with it, when filing opens and closes, the departments that pay them, the ways to be paid, and whether each has its payout details on file (null: that way needs none). They are never shown or taken here: the person sees and changes them at payout_details.url. ${upkeep}`,
  group: "payroll",
  keywords: "salary wage how much will I be paid",
  kind: "read",
  openWorld: true,
  input: nothing,
  available: everyone,
  run: async (ctx) => {
    const mine = await myPayroll(ctx);
    if ("refusal" in mine) return refused(mine.refusal);
    const { period, current, latest, needsDetails } = mine;
    const why = whyNot(mine);
    const last = current ?? latest;
    return data({
      month: periodKeyOf(period),
      filing: {
        state: lower(mine.filingWindow),
        opens_at: period.filingOpensAt,
        // A month held open by hand has no closing date until somebody gives it one.
        closes_at: isHeldOpenPeriod(period) ? null : period.filingClosesAt,
        held_open: isHeldOpenPeriod(period),
      },
      request: current && {
        request_id: current.id,
        ...statusOf(current),
        net_usd: current.netTotal,
        ...payBy(current.paymentMethod),
        resubmit_by:
          current.status === "DECLINED" ? current.resubmitDeadline : null,
        sent_back_because:
          current.status === "DECLINED"
            ? (current.events.findLast((e) => e.toStatus === "DECLINED")
                ?.note ?? null)
            : null,
        can_ask_for_hours_change: mine.hoursAdjustable === true,
      },
      can_file_new: why === null && mine.canFileFresh,
      can_rewrite: why === null && replaceable(mine),
      why_not: why,
      paid_by_the_hour: mine.snapshot ? mine.hoursPreview !== undefined : null,
      pay_departments: mine.payDepartments.map(({ id, name }) => ({
        id,
        name,
      })),
      one_salary_per_department: filesSplit(mine.payDepartments),
      ways_to_be_paid: PAYROLL_METHODS_OFFERED.map((method) => ({
        ...payBy(method),
        // The labels of the form's fields, so the person knows what to have at hand.
        asked_for_on_the_website: paymentFieldsFor(method).map((field) =>
          field.required ? field.label : `${field.label} (optional)`,
        ),
        details_on_file: payoutDetailsOnFile(method, last?.paymentDetails),
      })),
      payout_details: {
        missing_on: needsDetails && {
          request_id: needsDetails.id,
          month: needsDetails.periodLabel,
        },
        url: siteUrl("/payroll"),
      },
    });
  },
});

const getMyPayRequest = defineTool({
  name: "get_my_pay_request",
  title: "Open my pay request",
  description:
    "One of the signed-in person's own pay requests in full: salary, bonuses, fines, expenses, net, Freshlog hours, each department's part, and its history with who decided what and why. Without request_id, this month's. Never the payout details, only whether they are on file.",
  group: "payroll",
  keywords: "salary wage",
  kind: "read",
  input: z
    .object({
      request_id: id(
        "One of their own, from list_my_pay_requests. Leave out for this month's.",
      ).optional(),
    })
    .strict(),
  available: everyone,
  run: async (ctx, { request_id }) => {
    if (!isReadable(ctx)) return refused(CLOSED);
    const { user } = ctx;
    await expireLapsedSubmissions();
    if (request_id !== undefined) {
      if ((await filerOf(request_id)) !== user.id) return notFound();
      const own = await requestById(request_id);
      return own ? data(detailOf(own)) : notFound();
    }
    const period = await ensureCurrentPeriod();
    const current = await prisma.payrollSubmission.findFirst({
      where: {
        userId: user.id,
        periodId: period.id,
        status: { not: "DRAFT" },
      },
      orderBy: { filing: "desc" },
      select: { id: true },
    });
    const own = current && (await requestById(current.id));
    return own
      ? data(detailOf(own))
      : refused(
          `There is no request for ${payrollPeriodLabel(period.year, period.month)} yet. list_my_pay_requests has the earlier ones.`,
        );
  },
});

const listMyPayRequests = defineTool({
  name: "list_my_pay_requests",
  title: "List my pay requests",
  description:
    "Every pay request the signed-in person has filed, newest first, with its status and net in USD. invoice_url opens its invoice on the website.",
  group: "payroll",
  keywords: "salary wage history",
  kind: "read",
  input: z.object(paging(100, 24)).strict(),
  available: everyone,
  run: async (ctx, page) => {
    if (!isReadable(ctx)) return refused(CLOSED);
    await expireLapsedSubmissions();
    const rows = await prisma.payrollSubmission.findMany({
      where: { userId: ctx.user.id, status: { not: "DRAFT" } },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        filing: true,
        status: true,
        netTotal: true,
        paymentMethod: true,
        submittedAt: true,
        processedAt: true,
        period: { select: { year: true, month: true } },
        parts: { select: { paidAt: true } },
      },
    });
    const { items, ...rest } = pageOf(rows, page);
    return data({
      requests: items.map((row) => ({
        request_id: row.id,
        month: periodKeyOf(row.period),
        ...(row.filing > 1 ? { request_of_the_month: row.filing } : {}),
        ...statusOf(row),
        net_usd: row.netTotal,
        ...payBy(row.paymentMethod),
        filed_at: row.submittedAt,
        paid_at: row.processedAt,
        invoice_url: siteUrl(invoicePath(row.id)),
      })),
      ...rest,
    });
  },
});

const previewPayRequest = defineTool({
  name: "preview_pay_request",
  title: "Preview my pay request",
  description: `What the signed-in person's request would hold if it were sent now: the bonuses and outstanding fines it pulls in, their unpaid Freshlog hours if they are paid by the hour, and the net for the salary and expenses given. It doesn't send the request. ${upkeep}`,
  group: "payroll",
  keywords: "how much will I be paid salary",
  kind: "read",
  openWorld: true,
  input: z
    .object({
      salary_usd: wholeDollars(
        "Base salary to work the net out with, all departments together. Leave Freshlog hours out: they are added.",
      ).optional(),
      expenses_usd: expensesTotal,
    })
    .strict(),
  available: everyone,
  run: async (ctx, typed) => {
    const mine = await myPayroll(ctx);
    if ("refusal" in mine) return refused(mine.refusal);
    const why = whyNot(mine);
    if (why !== null || !mine.snapshot) return refused(why ?? CLOSED);
    const { snapshot, hoursPreview } = mine;
    const net = netOf(mine, typed);
    return data(
      {
        month: periodKeyOf(mine.period),
        rewrites_request_id: replaceable(mine) ? mine.current!.id : null,
        bonuses_usd: snapshot.bonusesTotal,
        fines_usd: snapshot.finesTotal,
        // Without ids: these are lines of the ledger, and no request has them yet.
        ...ledgerLines({
          bonusLines: snapshot.bonusLines.map((line) => ({
            amount: line.amount,
            note: line.note,
            awardedAt: line.awardedAt,
          })),
          fineLines: snapshot.fineLines.map((line) => ({
            amount: line.amount,
            type: line.type,
            note: line.note,
            issuedAt: line.issuedAt,
          })),
        }),
        hours: hoursPreview
          ? {
              salary_usd: hoursPreview.salary,
              sessions: hoursLines(hoursPreview.lines),
              missed_and_not_paid: (hoursPreview.missed?.sessions ?? []).map(
                ({ date, student, program, minutes }) => ({
                  date,
                  student,
                  program,
                  minutes,
                }),
              ),
            }
          : null,
        net_usd: net,
      },
      net !== null && net < 0
        ? "The fines are more than the rest, and a request can't be sent below zero."
        : "The net is rounded once, to whole dollars.",
    );
  },
});

const requestHoursChange = defineTool({
  name: "request_hours_change",
  title: "Ask to change my hours salary",
  description:
    "Asks for a change to a salary that came from Freshlog hours, on this month's request, while it still waits for approval. It changes no figure: the department lead decides, or finance when there is no other lead, and is notified. One question at a time. Sessions missing from Freshlog are logged there instead.",
  group: "payroll",
  kind: "write",
  openWorld: true,
  input: z
    .object({
      request_id: id("This month's request, from get_payroll_status."),
      note: changeNote,
      expected_salary_usd: wholeDollars(
        "The salary they expected. Leave out if they don't say.",
      ).optional(),
    })
    .strict(),
  available: everyone,
  run: async (ctx, { request_id, note, expected_salary_usd }) => {
    if (!isOpen(ctx)) return refused(CLOSED);
    if ((await filerOf(request_id)) !== ctx.user.id) return notFound();
    const mine = await myPayroll(ctx);
    if ("refusal" in mine) return refused(mine.refusal);
    // The page has the form on this month's request alone.
    if (mine.current?.id !== request_id)
      return refused(
        "Only this month's request can be asked about here. Finance can send an earlier one back.",
        "request_id",
      );
    return fromActionState(
      await requestHoursAdjustment(request_id, {
        note,
        expectedSalary:
          expected_salary_usd === undefined ? "" : String(expected_salary_usd),
      }),
      `Asked. Whoever decides it was notified, and the ${requestLabel(mine)} figures aren't final until they have.`,
    );
  },
});

const getMyLiveHours = defineTool({
  name: "get_my_live_hours",
  title: "My hours so far",
  description:
    "For somebody paid by their Freshlog hours: one month's sessions with minutes, rate and whether each is paid, filed or still open, the month's totals, and what a request sent now would carry as salary. Read live from Freshlog. Sessions a student missed are not paid, and are counted apart.",
  group: "payroll",
  kind: "read",
  openWorld: true,
  input: z
    .object({
      month: z
        .string()
        .regex(MONTH, "Write the month as YYYY-MM.")
        .optional()
        .describe("The month as YYYY-MM. Leave out for this one."),
      ...paging(100, 60),
    })
    .strict(),
  available: everyone,
  run: async (ctx, { month: wanted, ...page }) => {
    const live = await liveHoursForUserId(ctx.user.id);
    if (live.state === "none")
      return refused("This person isn't paid by Freshlog hours.");
    if (live.state !== "ok") return refused(live.message);
    const { data: hours } = live;
    const months = monthKeys(hours.startsOn, hours.today);
    const key = wanted ?? hours.today.slice(0, 7);
    if (wanted !== undefined && !months.includes(wanted))
      return refused(`Hours count from ${hours.startsOn} to today.`, "month");
    const view = monthView(hours, key);
    const usd = (minuteCents: number) => Math.round(minuteCents / 60) / 100;
    const { items, ...rest } = pageOf(
      view.days.flatMap((day) => day.sessions),
      page,
    );
    return data({
      month: key,
      counts_from: hours.startsOn,
      rates: hours.rates.map((rate) => ({
        from: rate.effectiveFrom,
        usd_per_hour: fromCents(rate.centsPerHour),
      })),
      minutes: view.minutes,
      earned_usd: usd(view.minuteCents),
      paid_usd: usd(view.byStatus.paid),
      filed_usd: usd(view.byStatus.filed),
      open_usd: usd(view.byStatus.open),
      missed_minutes: view.missedMinutes,
      next_request: hours.next && {
        salary_usd: hours.next.salary,
        minutes: hours.next.minutes,
      },
      sessions: items.map((one) => ({
        date: one.date,
        student: one.student,
        program: one.program,
        minutes: one.minutes,
        ...(one.status === "missed"
          ? {}
          : { rate_usd_per_hour: fromCents(one.centsPerHour) }),
        status:
          one.status === "typed" ? "in_a_month_filed_by_hand" : one.status,
        ...(one.noShow && one.status !== "missed"
          ? { student_absent: true }
          : {}),
        ...(one.extra ? { extra_time: true } : {}),
        ...(one.disputed ? { disputed_by_student: true } : {}),
      })),
      ...rest,
    });
  },
});

const listPayrollPeriods = defineTool({
  name: "list_payroll_periods",
  title: "List payroll months",
  description:
    "The months payroll has, newest first, with when filing opens and closes for each, and which one is current. Other payroll tools take month as it is written here.",
  group: "payroll",
  kind: "read",
  input: z.object(paging(60, 12)).strict(),
  available: everyone,
  run: async (ctx, page) => {
    if (!isReadable(ctx)) return refused(CLOSED);
    const now = new Date();
    const current = await ensureCurrentPeriod(prisma, now);
    const periods = await prisma.payrollPeriod.findMany({
      orderBy: [{ year: "desc" }, { month: "desc" }],
      select: {
        id: true,
        year: true,
        month: true,
        filingOpensAt: true,
        filingClosesAt: true,
      },
    });
    const { items, ...rest } = pageOf(periods, page);
    return data({
      months: items.map((one) => ({
        month: periodKeyOf(one),
        label: payrollPeriodLabel(one.year, one.month),
        current: one.id === current.id,
        filing: lower(filingWindowState(one, now)),
        opens_at: one.filingOpensAt,
        closes_at: isHeldOpenPeriod(one) ? null : one.filingClosesAt,
      })),
      ...rest,
    });
  },
});

const getPayrollDocument = defineTool({
  name: "get_payroll_document",
  title: "Open an invoice or a receipt",
  description:
    "The address of a pay request's invoice (PDF) or of one expense's receipt, for the person to open signed in. Only the address: an invoice shows where the money goes, so its content is never given here. For their own requests, and those they approve, pay or review.",
  group: "payroll",
  kind: "read",
  input: z
    .object({
      kind: z
        .enum(["invoice", "receipt"])
        .describe("invoice takes a request_id, receipt a receipt_id."),
      id: id(
        "The request_id or receipt_id, from any tool that opens a request.",
      ),
    })
    .strict(),
  available: everyone,
  run: async (ctx, { kind, id: wanted }) => {
    if (!isReadable(ctx)) return refused(CLOSED);
    if (kind === "invoice") {
      const filer = await filerOf(wanted);
      if (!filer || !(await mayOpen(ctx, filer))) return notFound("id");
      const made = await prisma.payrollPdf.count({
        where: { submissionId: wanted },
      });
      return made === 0
        ? refused("That request has no invoice.", "id")
        : link(invoicePath(wanted), "The invoice, for the person to open.");
    }
    const receipt = await prisma.payrollReceipt.findUnique({
      where: { id: wanted },
      select: {
        expense: { select: { submission: { select: { userId: true } } } },
      },
    });
    if (!receipt || !(await mayOpen(ctx, receipt.expense.submission.userId)))
      return notFound("id");
    return link(receiptPath(wanted), "The receipt, for the person to open.");
  },
});

export const payrollMine: AnyTool[] = [
  getPayrollStatus,
  previewPayRequest,
  submitPayRequest,
  getMyPayRequest,
  listMyPayRequests,
  requestHoursChange,
  getMyLiveHours,
  listPayrollPeriods,
  getPayrollDocument,
];
