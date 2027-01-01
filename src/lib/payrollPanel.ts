// Server-only: a month of everybody's pay requests, as /payroll/panel shows it:
// a queue to work down, and the finance team's register of the same rows.
//
// It asks nobody's permission: the caller has checked canSeeAllPayroll, and
// that payroll is open to them or readable while closed.

import { prisma } from "@/lib/prisma";
import type { SheetRow } from "@/app/payroll/panel/register";
import {
  medianNet,
  type PanelFlag,
} from "@/app/payroll/_components/PanelFlags";
import { PART_VIEW_SELECT } from "@/app/payroll/_components/partViews";
import { COMPANY_TIME_ZONE, formatDateTimeTz, formatYmd } from "@/lib/dates";
import { adjustmentDeciders, openForAdjustment } from "@/lib/hoursAdjust";
import { HOURS_VIEW_SELECT } from "@/lib/hoursViews";
import {
  eligibleEmployees,
  ensureCurrentPeriod,
  expireLapsedSubmissions,
  filingWindowState,
  reconcilePayrollReminders,
} from "@/lib/payroll";
import { partAmount } from "@/lib/payrollParts";
import {
  payrollPeriodLabel,
  PAYROLL_METHOD_LABEL,
  type PayrollStatus,
} from "@/lib/payrollTypes";
import { departmentLine } from "@/lib/team";

/**
 * Queue display order: what is waiting on the reviewer first, then what is
 * back with the filer, then the record. DRAFT is deliberately absent — see
 * MONTH_SCOPE below.
 */
const STATUS_ORDER: PayrollStatus[] = [
  "SUBMITTED",
  "APPROVED_BY_ADMIN",
  // Waiting on someone who isn't the reviewer, so it sorts below what they
  // can act on — but above the record, because it is money still coming.
  "WITH_LEAD",
  "DECLINED",
  "PROCESSED",
  "EXPIRED",
];

/**
 * What is still waiting on the reviewer, and so what a row can be PAID from —
 * the panel's copy of PAYABLE in app/payroll/finance/actions.ts. A filing
 * reaches this desk as SUBMITTED once the filer's department lead has approved
 * it, and APPROVED_BY_ADMIN is the legacy row the removed admin stage had
 * already approved.
 *
 * WITH_LEAD is absent from these counts — it is still on its lead's desk —
 * but finance can pay or decline one from its row all the same.
 */
export const AWAITING: PayrollStatus[] = ["SUBMITTED", "APPROVED_BY_ADMIN"];

/**
 * The month's real money: an EXPIRED filing is never paid (it rolls into the
 * next cycle), so it is not part of the total, is not a line on the register,
 * and is not counted when working out what a "typical" net looks like. Same
 * set the stats page counts, which is what makes every total reconcile.
 */
export const COUNTABLE: PayrollStatus[] = [
  "WITH_LEAD",
  "SUBMITTED",
  "DECLINED",
  "APPROVED_BY_ADMIN",
  "PROCESSED",
];

/**
 * The merged rule for what this page loads, reconciling what the two pages it
 * replaces used to fetch separately.
 *
 *   • DRAFT is never loaded, by either view. A draft only exists inside the
 *     filing transaction and is gone before it commits, so there is no such
 *     row to show — /payroll/review filtered it out in memory and the register
 *     excluded it by listing COUNTABLE; both meant the same thing.
 *
 *   • EXPIRED *is* loaded, because the queue must show it: a request that
 *     lapsed is part of the month's history and a reviewer looking for
 *     someone's filing needs to find it rather than conclude they never filed.
 *     The register then drops it again (COUNTABLE) and says so in a footnote,
 *     because an expired filing settles no money and a register is a record of
 *     money moving. So the two views disagree about EXPIRED on purpose, and
 *     they now disagree over one loaded set instead of two queries that could
 *     drift apart.
 */
const MONTH_SCOPE = { status: { not: "DRAFT" } } as const;

/**
 * The company's calendar day as "YYYY-MM-DD", for the register's Date column.
 *
 * lib/dates offers a UTC calendar day (`toYmd`) and a full Tashkent stamp
 * (`formatDateTimeTz`), and neither is what a register wants: a request filed
 * at 21:00 Tashkent is already the next day in UTC, so `toYmd` would file it
 * under tomorrow. en-CA is the locale whose short date is already in ISO
 * order, which both `formatYmd` and a spreadsheet can read.
 */
const tashkentYmd = new Intl.DateTimeFormat("en-CA", {
  timeZone: COMPANY_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * When a legacy row landed on the reviewer's desk: the last hand-off from the
 * admin stage that used to exist, read off the audit trail. Only an
 * APPROVED_BY_ADMIN row has one — everything filed since goes straight to the
 * reviewer, so its clock starts at `lastSubmittedAt` instead.
 */
export function approvedAt(
  events: readonly { toStatus: string; createdAt: Date }[],
): Date | null {
  const handoff = [...events]
    .reverse()
    .find((e) => e.toStatus === "APPROVED_BY_ADMIN");
  return handoff?.createdAt ?? null;
}

/** "2026-08": how a month is named in a link, and in anything that asks for one. */
export const periodKeyOf = (x: { year: number; month: number }) =>
  `${x.year}-${String(x.month).padStart(2, "0")}`;

/** The month `key` names ("2026-08"), or the current one when it names none. */
export async function loadPanelMonth(key: string | undefined, now: Date) {
  await expireLapsedSubmissions(now);
  await reconcilePayrollReminders(now);
  const currentPeriod = await ensureCurrentPeriod(prisma, now);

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
  const selected =
    periods.find((x) => periodKeyOf(x) === key) ??
    periods.find((x) => x.id === currentPeriod.id) ??
    periods[0];
  // Read through filingWindowState, not off the column: a month held open
  // (PAYROLL_HELD_OPEN) is past its stored cutoff and still accepting filings,
  // so the raw comparison would report it closed and start naming people who
  // "did not file" while they still can.
  const periodClosed = filingWindowState(selected, now) === "CLOSED";

  /**
   * The month, loaded ONCE. Both views are readings of these same rows: two
   * queries is how a register and a queue end up disagreeing about a month.
   *
   * The explicit order is load-bearing for the register. Postgres returns an
   * unordered heap and an UPDATE physically moves a row, so without it,
   * recording one figure reshuffled the table under the person doing it —
   * which is how a number ends up typed against the wrong name.
   */
  const submissions = await prisma.payrollSubmission.findMany({
    where: { periodId: selected.id, ...MONTH_SCOPE },
    orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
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
      graceDayUsed: true,
      processedAt: true,
      // The register's three hand-recorded columns.
      amountUzs: true,
      amountSgdCents: true,
      wiseFeeCents: true,
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          avatar: true,
          memberships: {
            select: { role: true, department: { select: { name: true } } },
          },
        },
      },
      bonusLines: {
        orderBy: { awardedAt: "asc" },
        select: { id: true, amount: true, note: true, awardedAt: true },
      },
      fineLines: {
        orderBy: { issuedAt: "asc" },
        select: {
          id: true,
          amount: true,
          type: true,
          note: true,
          issuedAt: true,
        },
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
    },
  });

  // Who never filed this period (any non-draft submission counts as filed).
  const employees = await eligibleEmployees(prisma);
  const filedIds = new Set(submissions.map((s) => s.user.id));
  const unfiled = employees.filter((e) => !filedIds.has(e.id));

  const toPay = submissions.filter((s) => AWAITING.includes(s.status));
  const paid = submissions.filter((s) => s.status === "PROCESSED");
  const countable = submissions.filter((s) => COUNTABLE.includes(s.status));
  const partlyPaidTotal = toPay.reduce((s, x) => s + paidSoFar(x), 0);
  const toPayTotal =
    toPay.reduce((s, x) => s + x.netTotal, 0) - partlyPaidTotal;
  const toPaySources = new Set(toPay.map((s) => s.paymentMethod)).size;
  const paidTotal = paid.reduce((s, x) => s + x.netTotal, 0) + partlyPaidTotal;
  const monthTotal = countable.reduce((s, x) => s + x.netTotal, 0);

  /**
   * An unpaid request crosses the filing cutoff by design, so one filed in
   * July can still be waiting while this page is showing August. The old
   * /payroll/finance listed every period at once and could not miss one; a
   * month-scoped panel can, so the months with outstanding payments are named
   * here rather than quietly left off. Two scalar columns over a handful of
   * rows — this is a pointer to work, not a second load of the month.
   */
  const elsewhere = await prisma.payrollSubmission.findMany({
    where: { status: { in: AWAITING }, periodId: { not: selected.id } },
    select: { periodId: true, netTotal: true },
  });
  const carryOver = periods
    .map((x) => {
      const rows = elsewhere.filter((e) => e.periodId === x.id);
      return {
        id: x.id,
        key: periodKeyOf(x),
        label: payrollPeriodLabel(x.year, x.month),
        count: rows.length,
        total: rows.reduce((s, r) => s + r.netTotal, 0),
      };
    })
    .filter((x) => x.count > 0);

  // "Typical" for this month, used to flag a net that towers over the rest.
  // Expired filings are excluded so a dead row can't skew the middle.
  const median = medianNet(countable.map((s) => s.netTotal));

  /**
   * The queue's own order: most urgent status first, then oldest first inside
   * a status — the order someone working top-down should follow. Sorting a
   * copy leaves `submissions` in the register's order, and because that order
   * is already total (submittedAt, then id) this sort is deterministic too.
   */
  const queue = [...submissions].sort(
    (a, b) =>
      STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) ||
      (a.lastSubmittedAt?.getTime() ?? 0) - (b.lastSubmittedAt?.getTime() ?? 0),
  );

  return {
    periods,
    selected,
    periodClosed,
    submissions,
    unfiled,
    toPay,
    paid,
    countable,
    toPaySources,
    toPayTotal,
    paidTotal,
    monthTotal,
    carryOver,
    median,
    queue,
  };
}

export type PanelSubmission = Awaited<
  ReturnType<typeof loadPanelMonth>
>["submissions"][number];

/**
 * How much of a request split by department has already gone out while the
 * rest waits (PayrollPart). It counts as paid, not as still to pay — or a
 * request one department has settled would read as wholly owed.
 */
export const paidSoFar = (s: {
  status: PayrollStatus;
  netTotal: number;
  parts: { salary: number; carriesLedger: boolean; paidAt: Date | null }[];
}) =>
  s.status === "PROCESSED"
    ? 0
    : s.parts
        .filter((p) => p.paidAt !== null)
        .reduce((sum, p) => sum + partAmount(p, s.parts, s.netTotal), 0);

/**
 * The changes to an hours salary that only finance can decide (the filer has no
 * other lead, or is the lead), by request: the panel offers those to a reviewer.
 */
export async function adjustmentsForFinance(
  submissions: readonly PanelSubmission[],
  viewerId: string,
) {
  const decidable = new Map<
    string,
    PanelSubmission["hoursAdjustments"][number]
  >();
  for (const s of submissions) {
    const pending = s.hoursAdjustments.find((a) => a.status === "PENDING");
    if (!pending) continue;
    const deciders = await adjustmentDeciders(prisma, {
      userId: s.user.id,
      parts: s.parts,
    });
    if (
      openForAdjustment(s.status, deciders) &&
      deciders.finance &&
      deciders.ids.includes(viewerId) &&
      s.user.id !== viewerId
    ) {
      decidable.set(s.id, pending);
    }
  }
  return decidable;
}

/**
 * The register reads chronologically, oldest first — the order the money
 * moved. `submittedAt` is when the request was first filed and is the date
 * the sheet records; `lastSubmittedAt` only stands in for rows written
 * before that column existed, a fallback the query cannot express. `id`
 * breaks the tie, because two people filing in the same second is ordinary
 * and the rows must not swap places between renders.
 */
export function registerRows(
  countable: readonly PanelSubmission[],
  year: number,
): SheetRow[] {
  const filedAt = (s: PanelSubmission) => s.submittedAt ?? s.lastSubmittedAt;
  return [...countable]
    .sort(
      (a, b) =>
        (filedAt(a)?.getTime() ?? 0) - (filedAt(b)?.getTime() ?? 0) ||
        a.id.localeCompare(b.id),
    )
    .map((s) => {
      const at = filedAt(s);
      const ymd = at ? tashkentYmd.format(at) : "";
      return {
        id: s.id,
        // The year is in the page heading, so the cell drops it and stays narrow.
        dateLabel: at ? formatYmd(ymd, year) : "—",
        dateYmd: ymd,
        dateTitle: at ? formatDateTimeTz(at) : "Filing date unknown",
        name: s.user.name ?? s.user.email ?? "—",
        deptLine: departmentLine(s.user.memberships),
        amountUzs: s.amountUzs,
        amountSgdCents: s.amountSgdCents,
        wiseFeeCents: s.wiseFeeCents,
        sourceLabel: PAYROLL_METHOD_LABEL[s.paymentMethod],
        baseSalary: s.baseSalary,
        bonusesTotal: s.bonusesTotal,
        finesTotal: s.finesTotal,
        netTotal: s.netTotal,
      };
    });
}

/**
 * What finance should notice on an hours request before paying it: that the
 * salary came from Freshlog, any session the student disputed, corrections to
 * earlier months, and a change the filer asked for or a lead approved.
 */
export function hoursFlags(s: {
  hoursPay: boolean;
  hoursLines: { minutes: number; disputed: boolean }[];
  hoursAdjustments: { status: string }[];
}): PanelFlag[] {
  if (!s.hoursPay) return [];
  const flags: PanelFlag[] = [{ label: "Freshlog hours", tone: "size" }];
  const disputed = s.hoursLines.filter(
    (l) => l.disputed && l.minutes > 0,
  ).length;
  if (disputed > 0) flags.push({ label: `${disputed} disputed`, tone: "wait" });
  if (s.hoursLines.some((l) => l.minutes < 0))
    flags.push({ label: "Corrections", tone: "wait" });
  if (s.hoursAdjustments.some((a) => a.status === "PENDING")) {
    flags.push({ label: "Hours change asked", tone: "wait" });
  } else if (s.hoursAdjustments.some((a) => a.status === "APPROVED")) {
    flags.push({ label: "Hours adjusted", tone: "wait" });
  }
  return flags;
}
