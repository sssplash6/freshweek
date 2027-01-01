import * as z from "zod";

import { sizeFlag, waitingFlag } from "@/app/payroll/_components/PanelFlags";
import { registerCsv } from "@/app/payroll/panel/register";
import { sumRecorded } from "@/app/payroll/panel/figures";
import {
  data,
  defineTool,
  id,
  pageOf,
  paging,
  refused,
  type AnyTool,
} from "@/lib/mcp/define";
import { leads, movesOn } from "@/lib/mcp/tools/payroll/desk";
import {
  CLOSED,
  detailOf,
  filerOf,
  fromCents,
  isOpen,
  isReadable,
  lower,
  mayOpen,
  month,
  nameOf,
  noSuchMonth,
  notFound,
  payBy,
  requestById,
  statusOf,
  upkeep,
} from "@/lib/mcp/tools/payroll/shared";
import { loadHourlyMentors } from "@/lib/hoursMentors";
import { expireLapsedSubmissions } from "@/lib/payroll";
import {
  approvedAt,
  AWAITING,
  COUNTABLE,
  hoursFlags,
  loadPanelMonth,
  paidSoFar,
  periodKeyOf,
  registerRows,
  type PanelSubmission,
} from "@/lib/payrollPanel";
import { loadPayrollStats, ZERO, type Sums } from "@/lib/payrollStats";
import {
  approvable,
  loadTeamMonth,
  settleable,
  settleNet,
  undoable,
} from "@/lib/payrollTeam";
import {
  isHeldOpenPeriod,
  PAYROLL_METHOD_LABEL,
  PAYROLL_METHODS,
  payrollPeriodLabel,
  type PayrollMethod,
  type PayrollStatus,
} from "@/lib/payrollTypes";
import { prisma } from "@/lib/prisma";

/** Looking at other people's pay requests: everybody's for a reviewer, their team's for a lead. */

const seesAll = ({ facts }: { facts: { seesAllPayroll: boolean } }) =>
  facts.seesAllPayroll;

const enumOf = <T extends string>(values: readonly T[]) =>
  z.enum(values.map(lower) as [Lowercase<T>, ...Lowercase<T>[]]);

const STATUSES = [
  "WITH_LEAD",
  "SUBMITTED",
  "APPROVED_BY_ADMIN",
  "DECLINED",
  "PROCESSED",
  "EXPIRED",
] as const satisfies PayrollStatus[];

const department = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .optional()
  .describe("A department's name, to count only its people.");

async function knownDepartment(name: string | undefined) {
  if (name === undefined) return null;
  const found = await prisma.department.findFirst({
    where: { name },
    select: { id: true },
  });
  return found
    ? null
    : refused(
        "There is no department with exactly that name. list_departments has them.",
        "department",
      );
}

const seats = (person: { memberships: { department: { name: string } }[] }) =>
  person.memberships.map((seat) => seat.department.name);

const waitingSince = (s: PanelSubmission) =>
  s.status === "SUBMITTED" || s.status === "WITH_LEAD"
    ? s.lastSubmittedAt
    : s.status === "APPROVED_BY_ADMIN"
      ? approvedAt(s.events)
      : null;

const filingOf = (
  period: Parameters<typeof isHeldOpenPeriod>[0] & { filingClosesAt: Date },
  closed: boolean,
) => ({
  filing_closed: closed,
  // A month held open by hand has no closing date until somebody gives it one.
  filing_closes_at: isHeldOpenPeriod(period) ? null : period.filingClosesAt,
});

const listPayRequests = defineTool({
  name: "list_pay_requests",
  title: "List everybody's pay requests",
  description: `Everybody's pay requests for one month, for the people who review payroll: who, status, net in USD, how long it has waited, and what stands out. With the month's totals, money by way of payment, how many haven't filed, and other months with unpaid requests. get_pay_request opens one. ${upkeep}`,
  group: "payroll",
  keywords: "salary salaries wages",
  kind: "read",
  openWorld: true,
  input: z
    .object({
      month,
      status: enumOf(STATUSES)
        .optional()
        .describe(
          "with_lead waits for the department lead, submitted and approved_by_admin for payment, processed is paid. The totals don't follow this one.",
        ),
      department,
      pay_by: enumOf(PAYROLL_METHODS)
        .optional()
        .describe("Only requests paid this way."),
      search: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .optional()
        .describe("Part of a name, department, status or way of payment."),
      sort: z
        .enum(["needs_action", "waited", "amount", "name"])
        .default("needs_action")
        .describe(
          "What needs a decision first, the longest waiting, the largest amount, or by name.",
        ),
      ...paging(100, 40),
    })
    .strict(),
  available: seesAll,
  run: async (ctx, given) => {
    if (!isReadable(ctx)) return refused(CLOSED);
    const wrong = await knownDepartment(given.department);
    if (wrong) return wrong;
    const now = new Date();
    const all = await loadPanelMonth(given.month, now);
    const { selected, median } = all;
    if (given.month && periodKeyOf(selected) !== given.month)
      return noSuchMonth();

    const q = given.search?.toLowerCase();
    const inView = all.queue.filter(
      (s) =>
        (!given.pay_by || lower(s.paymentMethod) === given.pay_by) &&
        (!given.department || seats(s.user).includes(given.department)) &&
        (!q ||
          [
            nameOf(s.user),
            ...seats(s.user),
            PAYROLL_METHOD_LABEL[s.paymentMethod],
            statusOf(s).status_label,
          ]
            .join(" ")
            .toLowerCase()
            .includes(q)),
    );
    const rows = inView.filter(
      (s) => !given.status || lower(s.status) === given.status,
    );
    const since = (s: PanelSubmission) =>
      waitingSince(s)?.getTime() ?? Number.MAX_SAFE_INTEGER;
    if (given.sort === "waited") rows.sort((a, b) => since(a) - since(b));
    if (given.sort === "amount") rows.sort((a, b) => b.netTotal - a.netTotal);
    if (given.sort === "name")
      rows.sort((a, b) => nameOf(a.user).localeCompare(nameOf(b.user)));

    const sum = (list: readonly PanelSubmission[]) =>
      list.reduce((total, s) => total + s.netTotal, 0);
    const toPay = inView.filter((s) => AWAITING.includes(s.status));
    const paid = inView.filter((s) => s.status === "PROCESSED");
    const partly = toPay.reduce((total, s) => total + paidSoFar(s), 0);
    const { items, ...rest } = pageOf(rows, given);
    return data({
      month: periodKeyOf(selected),
      ...filingOf(selected, all.periodClosed),
      totals: {
        requests: inView.length,
        to_pay_usd: sum(toPay) - partly,
        to_pay_requests: toPay.length,
        paid_usd: sum(paid) + partly,
        paid_requests: paid.length,
        month_usd: sum(inView.filter((s) => COUNTABLE.includes(s.status))),
      },
      by_way_of_payment: PAYROLL_METHODS.flatMap((method) => {
        const same = rows.filter((s) => s.paymentMethod === method);
        return same.length === 0
          ? []
          : [{ ...payBy(method), requests: same.length, net_usd: sum(same) }];
      }),
      not_filed: all.unfiled.filter(
        (person) =>
          (!given.department || seats(person).includes(given.department)) &&
          (!q ||
            [nameOf(person), ...seats(person)]
              .join(" ")
              .toLowerCase()
              .includes(q)),
      ).length,
      other_months_to_pay: all.carryOver.map((other) => ({
        month: other.key,
        requests: other.count,
        net_usd: other.total,
      })),
      requests: items.map((s) => ({
        request_id: s.id,
        person: nameOf(s.user),
        departments: seats(s.user),
        ...statusOf(s),
        net_usd: s.netTotal,
        ...(paidSoFar(s) > 0 ? { already_paid_usd: paidSoFar(s) } : {}),
        ...payBy(s.paymentMethod),
        filed_at: s.lastSubmittedAt,
        waiting_since: waitingSince(s),
        ...(s.status === "WITH_LEAD" && s.parts.length > 0
          ? {
              waiting_for_lead_of: s.parts
                .filter((part) => part.approvedAt === null)
                .map((part) => part.departmentName),
            }
          : {}),
        flags: [
          waitingFlag(waitingSince(s), now),
          sizeFlag(s.netTotal, median),
          ...hoursFlags(s),
        ].flatMap((flag) => (flag ? [flag.label] : [])),
      })),
      ...rest,
    });
  },
});

const getPayRequest = defineTool({
  name: "get_pay_request",
  title: "Open somebody's pay request",
  description:
    "One pay request in full, for the people who review payroll and for the department lead who approves it: salary, bonuses, fines, expenses with their receipts, net, Freshlog hours, each department's part, its history, the ids other tools take, and which tools the signed-in person can use on it now. Never the payout details, only whether they are on file.",
  group: "payroll",
  kind: "read",
  input: z
    .object({
      request_id: id(
        "The request, from list_pay_requests or get_team_pay_requests.",
      ),
    })
    .strict(),
  available: async (ctx) => seesAll(ctx) || (await leads(ctx)),
  run: async (ctx, { request_id }) => {
    if (!isReadable(ctx)) return refused(CLOSED);
    await expireLapsedSubmissions();
    const filer = await filerOf(request_id);
    if (!filer || !(await mayOpen(ctx, filer))) return notFound();
    const request = await requestById(request_id);
    if (!request) return notFound();
    return data({
      ...detailOf(request),
      you_can: await movesOn(ctx, request),
    });
  },
});

/** The month a lead asks for, by the id their page knows it by; undefined for the current one. */
async function periodIdOf(
  key: string | undefined,
): Promise<string | undefined | null> {
  if (key === undefined) return undefined;
  const [year, number] = key.split("-").map(Number);
  const found = await prisma.payrollPeriod.findFirst({
    where: { year, month: number },
    select: { id: true },
  });
  return found?.id ?? null;
}

const listNotFiled = defineTool({
  name: "list_not_filed",
  title: "Who hasn't filed",
  description: `Who has sent no pay request for a month: everybody's for the people who review payroll, their own team's for a department lead. While filing_closed is false they still can. Nobody is fined for it: what is unpaid goes on the next month's request. ${upkeep}`,
  group: "payroll",
  keywords: "who has not submitted payroll salary",
  kind: "read",
  openWorld: true,
  input: z.object({ month, ...paging(200, 100) }).strict(),
  available: async (ctx) => seesAll(ctx) || (await leads(ctx)),
  run: async (ctx, { month: key, ...page }) => {
    if (!isReadable(ctx)) return refused(CLOSED);
    const now = new Date();
    if (seesAll(ctx)) {
      const all = await loadPanelMonth(key, now);
      if (key && periodKeyOf(all.selected) !== key) return noSuchMonth();
      const { items, ...rest } = pageOf(all.unfiled, page);
      return data({
        month: periodKeyOf(all.selected),
        of: "everybody",
        ...filingOf(all.selected, all.periodClosed),
        people: items.map((person) => ({
          id: person.id,
          name: nameOf(person),
          departments: seats(person),
        })),
        ...rest,
      });
    }
    const wanted = await periodIdOf(key);
    if (wanted === null) return noSuchMonth();
    const team = await loadTeamMonth({
      viewerId: ctx.user.id,
      scope: await ctx.facts.approvesPayOf(),
      wanted,
      now,
    });
    const { items, ...rest } = pageOf(team.unfiled, page);
    return data({
      month: periodKeyOf(team.selected),
      of: "your team",
      people: items.map((person) => ({ id: person.id, name: nameOf(person) })),
      ...rest,
    });
  },
});

const getTeamPayRequests = defineTool({
  name: "get_team_pay_requests",
  title: "My team's pay requests",
  description:
    "For a department lead: the pay requests of the people they approve, their own included, for one month, with what waits for their approval, what they can pay, the totals the team asked for in USD, and who hasn't filed. For somebody paid by several departments, team_share_usd is only the lead's part. get_pay_request opens one.",
  group: "payroll",
  kind: "read",
  input: z.object({ month, ...paging(100, 50) }).strict(),
  available: leads,
  run: async (ctx, { month: key, ...page }) => {
    if (!isOpen(ctx)) return refused(CLOSED);
    const { user, facts } = ctx;
    const wanted = await periodIdOf(key);
    if (wanted === null) return noSuchMonth();
    const team = await loadTeamMonth({
      viewerId: user.id,
      scope: await facts.approvesPayOf(),
      wanted,
      now: new Date(),
    });
    const { items, ...rest } = pageOf(team.rows, page);
    return data({
      month: periodKeyOf(team.selected),
      totals: {
        requests: team.counted.length,
        requested_usd: team.requestedTotal,
        bonuses_usd: team.compensationsTotal,
        expenses_usd: fromCents(team.expensesTotalCents),
        waiting_for_your_approval: team.waiting.length,
        ready_for_you_to_pay: team.toSettle.length,
        ready_for_you_to_pay_usd: team.settleTotal,
      },
      requests: items.map((row) => ({
        request_id: row.s.id,
        person: nameOf(row.s.user),
        ...statusOf(row.s),
        net_usd: row.s.netTotal,
        team_share_usd: row.share,
        ...payBy(row.s.paymentMethod),
        filed_at: row.s.lastSubmittedAt,
        waits_for_your_approval: approvable(row),
        ...(settleable(row, user.id)
          ? { you_can_pay_usd: settleNet(row) }
          : {}),
        ...(undoable(row, user.id) ? { you_can_undo_payment: true } : {}),
        ...(team.decidableAdjustment.has(row.s.id)
          ? { hours_change_to_decide: true }
          : {}),
      })),
      ...rest,
      not_filed: team.unfiled.map(nameOf),
    });
  },
});

const getPayoutSheet = defineTool({
  name: "get_payout_sheet",
  title: "The payout register",
  description: `A month's accounting register, for the people who review payroll: one line per request in the order filed, with USD salary, bonus, penalty and final amount, and the UZS, SGD and Wise fee that finance recorded (null: not recorded). format csv gives the whole month as the website's download. Lapsed requests are left out. ${upkeep}`,
  group: "payroll",
  keywords: "salaries to pay",
  kind: "read",
  openWorld: true,
  input: z
    .object({
      month,
      format: z
        .enum(["rows", "csv"])
        .default("rows")
        .describe("rows, a page at a time, or csv, all of it at once."),
      ...paging(200, 100),
    })
    .strict(),
  available: seesAll,
  run: async (ctx, { month: key, format, ...page }) => {
    if (!isReadable(ctx)) return refused(CLOSED);
    const { selected, countable } = await loadPanelMonth(key, new Date());
    if (key && periodKeyOf(selected) !== key) return noSuchMonth();
    const rows = registerRows(countable, selected.year);
    const name = periodKeyOf(selected);
    if (format === "csv")
      return data({
        month: name,
        filename: `payroll-${name}.csv`,
        csv: registerCsv(rows),
      });
    const cents = (value: number | null) =>
      value === null ? null : fromCents(value);
    const usd = (
      of: "baseSalary" | "bonusesTotal" | "finesTotal" | "netTotal",
    ) => rows.reduce((sum, row) => sum + row[of], 0);
    const { items, ...rest } = pageOf(rows, page);
    return data({
      month: name,
      totals: {
        amount_uzs: sumRecorded(rows.map((row) => row.amountUzs)),
        amount_sgd: cents(sumRecorded(rows.map((row) => row.amountSgdCents))),
        wise_fee: cents(sumRecorded(rows.map((row) => row.wiseFeeCents))),
        salary_usd: usd("baseSalary"),
        bonus_usd: usd("bonusesTotal"),
        penalty_usd: usd("finesTotal"),
        final_usd: usd("netTotal"),
      },
      lines: items.map((row) => ({
        request_id: row.id,
        date: row.dateYmd || null,
        person: row.name,
        departments: row.deptLine,
        amount_uzs: row.amountUzs,
        amount_sgd: cents(row.amountSgdCents),
        wise_fee: cents(row.wiseFeeCents),
        source: row.sourceLabel,
        salary_usd: row.baseSalary,
        bonus_usd: row.bonusesTotal,
        penalty_usd: row.finesTotal,
        final_usd: row.netTotal,
      })),
      ...rest,
    });
  },
});

const listHourlyMentors = defineTool({
  name: "list_hourly_mentors",
  title: "Who is paid by the hour",
  description:
    "The mentors Freshlog pays by the hour, for the people who review payroll: rate, minutes attended and missed, the FreshWeek account their hours are filed under, and what needs attention: no account, two accounts on one Freshlog email, or a month filed by hand. Read live from Freshlog. Finance also sees which accounts are linked to another Freshlog email.",
  group: "payroll",
  kind: "read",
  openWorld: true,
  input: z.object(paging(100, 50)).strict(),
  available: seesAll,
  run: async (ctx, page) => {
    if (!isOpen(ctx)) return refused(CLOSED);
    const { mentors, problem, users, rows, attention } =
      await loadHourlyMentors();
    if (!mentors) return refused(problem ?? "Freshlog didn't answer.");
    const { items, ...rest } = pageOf(rows, page);
    return data({
      need_attention: attention,
      mentors: items.map(
        ({ m, paidFrom, user, lead, clash, byHand, latest }) => ({
          freshlog_email: m.email,
          name: m.name,
          // Zero while the first rate has not begun.
          rate_usd_per_hour:
            m.centsPerHour > 0 ? fromCents(m.centsPerHour) : null,
          rate_from: m.paidFrom,
          paid_by_the_hour_from: paidFrom,
          attended_minutes: m.payableMinutes,
          missed_minutes: m.missedMinutes,
          account: user && { id: user.id, name: nameOf(user) },
          ...(clash
            ? {
                clash: clash.map((one) => ({ id: one.id, name: nameOf(one) })),
              }
            : {}),
          // A lead types their salary, so the rate isn't used.
          ...(lead ? { leads_so_files_by_hand: true } : {}),
          months_filed_by_hand: byHand.map((s) => periodKeyOf(s.period)),
          latest_request: latest && {
            request_id: latest.id,
            month: periodKeyOf(latest.period),
            status: lower(latest.status),
            by_the_hour: latest.hoursPay,
          },
        }),
      ),
      ...rest,
      ...(ctx.facts.isFinance
        ? {
            linked_accounts: users.flatMap((one) =>
              one.freshlogEmail
                ? [
                    {
                      id: one.id,
                      name: nameOf(one),
                      freshlog_email: one.freshlogEmail,
                    },
                  ]
                : [],
            ),
          }
        : {}),
    });
  },
});

const sumsOf = (sums: Sums) => ({
  requests: sums.count,
  net_usd: sums.net,
  salaries_usd: sums.base,
  bonuses_usd: sums.bonuses,
  fines_usd: sums.fines,
  expenses_usd: fromCents(sums.expensesCents),
});

const getPayrollStats = defineTool({
  name: "get_payroll_stats",
  title: "Payroll in numbers",
  description: `For the people who review payroll: a month's totals in USD beside the month before, the twelve months up to it, net by department, how people are paid, and how many filed. Requests still with a department lead are not counted here, although list_pay_requests counts them. Somebody in two departments counts in both. ${upkeep}`,
  group: "payroll",
  kind: "read",
  openWorld: true,
  input: z.object({ month, department }).strict(),
  available: seesAll,
  run: async (ctx, { month: key, department: dept }) => {
    if (!isOpen(ctx)) return refused(CLOSED);
    const wrong = await knownDepartment(dept);
    if (wrong) return wrong;
    const stats = await loadPayrollStats({ key, dept, now: new Date() });
    const { selected, byPeriod } = stats;
    if (key && periodKeyOf(selected) !== key) return noSuchMonth();
    return data({
      month: periodKeyOf(selected),
      label: payrollPeriodLabel(selected.year, selected.month),
      department: dept ?? null,
      filed: stats.current.count,
      people: stats.employees.length,
      outstanding: stats.outstanding.length,
      this_month: sumsOf(stats.current),
      month_before: stats.prev && sumsOf(stats.prev),
      months: stats.window.map((one) => {
        const sums = byPeriod.get(one.id) ?? ZERO;
        return {
          month: periodKeyOf(one),
          net_usd: sums.net,
          bonuses_usd: sums.bonuses,
          fines_usd: sums.fines,
        };
      }),
      // Every department, whichever one the rest is about.
      by_department: [...stats.deptSums]
        .sort((a, b) => b[1] - a[1])
        .map(([name, net_usd]) => ({ department: name, net_usd })),
      by_way_of_payment: [...stats.methodCounts]
        .sort((a, b) => b[1] - a[1])
        .map(([method, requests]: [PayrollMethod, number]) => ({
          ...payBy(method),
          requests,
        })),
    });
  },
});

export const reviewReads: AnyTool[] = [
  getTeamPayRequests,
  listPayRequests,
  getPayRequest,
  listNotFiled,
  getPayoutSheet,
  getPayrollStats,
  listHourlyMentors,
];
