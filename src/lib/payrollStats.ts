// Server-only: payroll added up, as /payroll/stats shows it: one month against
// the one before, the twelve months to it, and where the money went.
//
// It asks nobody's permission: the caller has checked canSeeAllPayroll and that
// payroll is open to them.

import { prisma } from "@/lib/prisma";
import {
  ensureCurrentPeriod,
  expireLapsedSubmissions,
  reconcilePayrollReminders,
} from "@/lib/payroll";
import { periodKeyOf } from "@/lib/payrollPanel";
import type { PayrollMethod } from "@/lib/payrollTypes";

// Money that is real for a month: filed and alive. EXPIRED filings never get
// paid (they roll to the next cycle), so they count as outstanding instead.
const COUNTABLE = [
  "SUBMITTED",
  "DECLINED",
  "APPROVED_BY_ADMIN",
  "PROCESSED",
] as const;

// Everything here is whole dollars except expenses, which are summed in cents
// and only rounded once, where they are shown — the same rule the
// payout itself follows.
export type Sums = {
  net: number;
  base: number;
  bonuses: number;
  fines: number;
  expensesCents: number;
  count: number;
};
export const ZERO: Sums = {
  net: 0,
  base: 0,
  bonuses: 0,
  fines: 0,
  expensesCents: 0,
  count: 0,
};

function addTo(
  s: Sums,
  x: {
    netTotal: number;
    baseSalary: number;
    bonusesTotal: number;
    finesTotal: number;
    expensesTotalCents: number;
  },
): Sums {
  return {
    net: s.net + x.netTotal,
    base: s.base + x.baseSalary,
    bonuses: s.bonuses + x.bonusesTotal,
    fines: s.fines + x.finesTotal,
    expensesCents: s.expensesCents + x.expensesTotalCents,
    count: s.count + 1,
  };
}

export async function loadPayrollStats({
  key,
  dept,
  now,
}: {
  /** "2026-08", or none for the current month. */
  key?: string;
  /** A department's name, to count only the people in it. */
  dept?: string;
  now: Date;
}) {
  await expireLapsedSubmissions(now);
  await reconcilePayrollReminders(now);
  const currentPeriod = await ensureCurrentPeriod(prisma, now);

  const periods = await prisma.payrollPeriod.findMany({
    orderBy: [{ year: "asc" }, { month: "asc" }],
    select: { id: true, year: true, month: true },
  });
  const selected =
    periods.find((x) => periodKeyOf(x) === key) ??
    periods.find((x) => x.id === currentPeriod.id) ??
    periods[periods.length - 1];

  const departments = await prisma.department.findMany({
    orderBy: { name: "asc" },
    select: { name: true },
  });

  const [employeesAll, subsAll] = await Promise.all([
    prisma.user.findMany({
      where: { approvedAt: { not: null }, memberships: { some: {} } },
      select: {
        id: true,
        memberships: { select: { department: { select: { name: true } } } },
      },
    }),
    prisma.payrollSubmission.findMany({
      where: { status: { in: [...COUNTABLE] } },
      select: {
        periodId: true,
        netTotal: true,
        baseSalary: true,
        bonusesTotal: true,
        finesTotal: true,
        expensesTotalCents: true,
        paymentMethod: true,
        user: {
          select: {
            id: true,
            memberships: { select: { department: { select: { name: true } } } },
          },
        },
      },
    }),
  ]);

  const inDept = (m: { department: { name: string } }[]) =>
    !dept || m.some((x) => x.department.name === dept);
  const employees = employeesAll.filter((e) => inDept(e.memberships));
  const subs = subsAll.filter((s) => inDept(s.user.memberships));

  // Scoped sums per period, for the tiles and both time charts.
  const byPeriod = new Map<string, Sums>();
  for (const s of subs) {
    byPeriod.set(s.periodId, addTo(byPeriod.get(s.periodId) ?? ZERO, s));
  }

  const selectedIdx = periods.findIndex((x) => x.id === selected.id);
  const window = periods.slice(Math.max(0, selectedIdx - 11), selectedIdx + 1);

  const current = byPeriod.get(selected.id) ?? ZERO;
  const prevCal =
    selected.month === 1
      ? { year: selected.year - 1, month: 12 }
      : { year: selected.year, month: selected.month - 1 };
  const prevPeriod = periods.find(
    (x) => x.year === prevCal.year && x.month === prevCal.month,
  );
  const prev = prevPeriod ? (byPeriod.get(prevPeriod.id) ?? ZERO) : null;

  // Selected month, this scope: who filed, how they're paid.
  const selectedSubs = subs.filter((s) => s.periodId === selected.id);
  const filedIds = new Set(selectedSubs.map((s) => s.user.id));
  const outstanding = employees.filter((e) => !filedIds.has(e.id));

  const methodCounts = new Map<PayrollMethod, number>();
  for (const s of selectedSubs) {
    methodCounts.set(
      s.paymentMethod,
      (methodCounts.get(s.paymentMethod) ?? 0) + 1,
    );
  }

  // Department roll-up for the month, across ALL departments (the filter above
  // scopes everything else). Multi-seat people count in each of their
  // departments — the house convention — so columns can overlap.
  const deptSums = new Map<string, number>();
  const selectedAll = subsAll.filter((s) => s.periodId === selected.id);
  for (const s of selectedAll) {
    for (const m of s.user.memberships) {
      deptSums.set(
        m.department.name,
        (deptSums.get(m.department.name) ?? 0) + s.netTotal,
      );
    }
  }

  return {
    periods,
    selected,
    departments,
    employees,
    byPeriod,
    window,
    current,
    prev,
    selectedSubs,
    outstanding,
    methodCounts,
    deptSums,
  };
}
