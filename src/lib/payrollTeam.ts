// Server-only: a department lead's payroll desk for one month, as /payroll/team
// shows it: what their people asked for, and which moves are theirs to make.
//
// It asks nobody's permission: the caller has checked that payroll is open to
// this viewer and worked out `scope` with approvalScopeFor.

import { prisma } from "@/lib/prisma";
import { PART_VIEW_SELECT } from "@/app/payroll/_components/partViews";
import { adjustmentDeciders } from "@/lib/hoursAdjust";
import { HOURS_VIEW_SELECT } from "@/lib/hoursViews";
import { ensureCurrentPeriod, expireLapsedSubmissions } from "@/lib/payroll";
import {
  approvableDepartments,
  ledDepartmentIds,
  partAmount,
  payableDepartments,
  type PartRow,
  type SeatRef,
} from "@/lib/payrollParts";
import type { PayrollStatus } from "@/lib/payrollTypes";

/**
 * What a lead's desk may PAY — the panel's AWAITING and finance's PAYABLE, one
 * list per surface because each is a copy for deciding what to draw and never
 * the guard (app/payroll/finance/actions.ts re-reads the status and the filer).
 *
 * WITH_LEAD is absent here as it is there: a request nobody has approved is
 * not payable by anyone, the lead included. They approve it first — which is
 * what puts their name in the audit trail as the person who vouched for it —
 * and settle it on the next pass.
 */
const PAYABLE: PayrollStatus[] = ["SUBMITTED", "APPROVED_BY_ADMIN"];

type TeamSubmission = {
  status: PayrollStatus;
  netTotal: number;
  user: { id: string; memberships: SeatRef[] };
  parts: PartRow[];
};

/** One request as this lead stands to it: which parts of it are theirs, and how far along. */
export function teamRow<S extends TeamSubmission>(
  s: S,
  viewerId: string,
  led: ReadonlySet<string>,
) {
  const seats = s.user.memberships.map((m) => ({
    role: m.role,
    departmentId: m.departmentId,
  }));
  const approveScope = approvableDepartments(viewerId, led, s.user.id, seats);
  const payScope = payableDepartments(viewerId, led, s.user.id, seats);
  const split = s.parts.length > 0;
  const priced = s.parts.map((p) => ({
    ...p,
    amount: partAmount(p, s.parts, s.netTotal),
  }));
  const inScope = (scope: ReadonlySet<string>) =>
    priced.filter((p) => p.departmentId !== null && scope.has(p.departmentId));
  const mine = inScope(approveScope);
  const myPayable = inScope(payScope);
  return {
    s,
    split,
    priced,
    approveScope,
    mine,
    myUnapproved: mine.filter((p) => p.approvedAt === null),
    myUnpaid: myPayable.filter((p) => p.paidAt === null),
    myPaid: myPayable.filter((p) => p.paidAt !== null),
    /** What this lead's departments are asked for. */
    share: split ? mine.reduce((sum, p) => sum + p.amount, 0) : s.netTotal,
    /** Whether the bonuses and expenses are on this lead's part. */
    carriesMine: !split || mine.some((p) => p.carriesLedger),
  };
}

type TeamRow = ReturnType<typeof teamRow<TeamSubmission>>;

/** Whether a row is waiting on this lead's approval, which is also when they may send it back. */
export const approvable = (r: TeamRow) =>
  r.s.status === "WITH_LEAD" && (!r.split || r.myUnapproved.length > 0);

/** Whether this lead can confirm the payment of a row now. */
export const settleable = (r: TeamRow, viewerId: string) =>
  PAYABLE.includes(r.s.status) &&
  r.s.user.id !== viewerId && // nobody pays their own
  (!r.split || r.myUnpaid.length > 0);

/** Whether this lead can take back a payment of a row. */
export const undoable = (r: TeamRow, viewerId: string) =>
  r.s.user.id !== viewerId &&
  (r.split ? r.myPaid.length > 0 : r.s.status === "PROCESSED");

/** What paying this row now would send: this lead's unpaid parts, or all of it. */
export const settleNet = (r: TeamRow) =>
  r.split ? r.myUnpaid.reduce((sum, p) => sum + p.amount, 0) : r.s.netTotal;

export async function loadTeamMonth({
  viewerId,
  scope,
  wanted,
  now,
}: {
  viewerId: string;
  scope: ReadonlySet<string>;
  /** The id of the month, or none for the current one. */
  wanted?: string;
  now: Date;
}) {
  // Same lazy sweeps every payroll surface runs before it reads, so nobody
  // sees or acts on a window that is really over.
  await expireLapsedSubmissions(now);
  const current = await ensureCurrentPeriod(prisma, now);

  const periods = await prisma.payrollPeriod.findMany({
    orderBy: [{ year: "desc" }, { month: "desc" }],
    select: { id: true, year: true, month: true },
  });
  const selected =
    periods.find((row) => row.id === wanted) ??
    periods.find((row) => row.id === current.id) ??
    periods[0];

  const scopeIds = [...scope];
  const submissions = await prisma.payrollSubmission.findMany({
    where: {
      periodId: selected.id,
      userId: { in: scopeIds },
      // DRAFT only exists inside the filing transaction, so there is never
      // such a row to show (the panel drops it for the same reason).
      status: { not: "DRAFT" },
    },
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
      lastSubmittedAt: true,
      resubmitDeadline: true,
      graceDayUsed: true,
      processedAt: true,
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          avatar: true,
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

  // A request split by department (PayrollPart) is this lead's only in part:
  // the parts of the departments they lead. Everything below that counts,
  // approves or pays works from `mine`, and an unsplit request is the whole
  // of itself, as it always was.
  const led = await ledDepartmentIds(prisma, viewerId);
  const rows = submissions.map((s) => teamRow(s, viewerId, led));

  // What the team asked for. EXPIRED filings are left out of the money: they
  // are never paid (they roll into the next cycle), so counting them would
  // overstate the month — the same rule the panel's totals use, which is what
  // keeps the two pages agreeing about a month.
  //
  // A split request counts only its parts in this lead's departments, and its
  // bonuses and expenses only when they ride on one of those parts.
  const counted = rows.filter((r) => r.s.status !== "EXPIRED");
  const requestedTotal = counted.reduce((sum, r) => sum + r.share, 0);
  const expensesTotalCents = counted.reduce(
    (sum, r) => sum + (r.carriesMine ? r.s.expensesTotalCents : 0),
    0,
  );
  const compensationsTotal = counted.reduce(
    (sum, r) => sum + (r.carriesMine ? r.s.bonusesTotal : 0),
    0,
  );
  const waiting = rows.filter(approvable);
  // Approved and unpaid: what this lead can settle now, and what the tick
  // column and the batch bar are handed. Same order as the list.
  const toSettle = rows.filter((r) => settleable(r, viewerId));
  const settleTotal = toSettle.reduce((sum, r) => sum + settleNet(r), 0);

  // A change to an hours salary waiting on someone: the form to decide it is
  // shown only to who lib/hoursAdjust.ts names (never the filer themselves).
  const decidableAdjustment = new Map<
    string,
    { id: string; note: string; expectedSalary: number | null }
  >();
  for (const s of submissions) {
    const pending = s.hoursAdjustments.find((a) => a.status === "PENDING");
    if (!pending || s.status !== "WITH_LEAD") continue;
    const deciders = await adjustmentDeciders(prisma, {
      userId: s.user.id,
      parts: s.parts,
    });
    if (deciders.ids.includes(viewerId) && s.user.id !== viewerId) {
      decidableAdjustment.set(s.id, pending);
    }
  }

  // Who on the team hasn't filed for this period at all — a lead chasing an
  // approval usually wants the other half of that list too.
  const filed = new Set(submissions.map((s) => s.user.id));
  const unfiled = await prisma.user.findMany({
    where: { id: { in: scopeIds.filter((id) => !filed.has(id)) } },
    orderBy: [{ name: "asc" }, { email: "asc" }],
    select: { id: true, name: true, email: true },
  });

  return {
    periods,
    selected,
    submissions,
    rows,
    counted,
    requestedTotal,
    expensesTotalCents,
    compensationsTotal,
    waiting,
    toSettle,
    settleTotal,
    decidableAdjustment,
    unfiled,
  };
}
