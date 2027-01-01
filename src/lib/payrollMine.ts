// Server-only: one person's own payroll as it stands now: this month's filing
// window, their request, what they may do with it, and what a filing would pull
// in. /payroll draws it.
//
// It asks nobody's permission: the caller has checked that payroll is open to
// this person (isPayrollOpenFor) and that they sit in a department.

import { prisma } from "@/lib/prisma";
import type { HoursView } from "@/app/payroll/_components/HoursBreakdown";
import { PART_VIEW_SELECT } from "@/app/payroll/_components/partViews";
import { adjustmentDeciders, openForAdjustment } from "@/lib/hoursAdjust";
import { billFor, hoursSourceFor } from "@/lib/hoursBilling";
import {
  HOURS_VIEW_SELECT,
  hoursViewOfBill,
  missedViewOf,
} from "@/lib/hoursViews";
import {
  ensureCurrentPeriod,
  expireLapsedSubmissions,
  filingWindowStateFor,
  inFlightSubmission,
  pullLedgerSnapshot,
  reconcilePayrollReminders,
  submissionNeedingPaymentDetails,
} from "@/lib/payroll";
import { anyPartPaid, payDepartmentsFor } from "@/lib/payrollParts";
import { payrollFilingsAllowed } from "@/lib/payrollTypes";
import { formatMoney } from "@/lib/penalties";

export async function loadMyPayroll(
  me: { id: string; email: string | null; freshlogEmail: string | null },
  now: Date,
) {
  // The lazy sweeps every payroll surface runs before reading: lapse dead
  // decline windows, and fire the once-per-period filing reminder when due.
  await expireLapsedSubmissions(now);
  await reconcilePayrollReminders(now);
  const period = await ensureCurrentPeriod(prisma, now);
  const filingWindow = filingWindowStateFor(me.email, period, now);
  const filingOpen = filingWindow === "OPEN";

  // The month's current request is its latest filing; an earlier one only
  // exists for someone allowed a second request (PAYROLL_EXTRA_FILINGS), and
  // is listed with the past requests.
  const current = await prisma.payrollSubmission.findFirst({
    where: { userId: me.id, periodId: period.id },
    orderBy: { filing: "desc" },
    select: {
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
      resubmitDeadline: true,
      processedAt: true,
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

  const history = await prisma.payrollSubmission.findMany({
    where: { userId: me.id, ...(current ? { NOT: { id: current.id } } : {}) },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      filing: true,
      periodId: true,
      status: true,
      netTotal: true,
      submittedAt: true,
      period: { select: { year: true, month: true } },
    },
  });

  // Prefill the form with how this person was paid last time.
  const latest = await prisma.payrollSubmission.findFirst({
    where: { userId: me.id },
    orderBy: { createdAt: "desc" },
    select: {
      baseSalary: true,
      paymentMethod: true,
      paymentDetails: true,
      parts: {
        select: {
          departmentId: true,
          salary: true,
          carriesLedger: true,
          carriesHours: true,
        },
      },
    },
  });

  // The departments that pay this person. Two or more and the request is split
  // by department (PayrollPart).
  const payDepartments = await payDepartmentsFor(prisma, me.id);

  // A request filed before the card/bank fields existed has nothing finance
  // can pay from, and the filer has no way to know. Ask, here and on the
  // dashboard, until it's answered.
  const needsDetails = await submissionNeedingPaymentDetails(me.id);

  // Allowed another request this month, and the last one is paid: the form
  // opens again below the paid request. The action re-checks all of it.
  const filingAgain =
    current?.status === "PROCESSED" &&
    current.filing < payrollFilingsAllowed(me.email, period);
  const canFileFresh = (!current || filingAgain) && filingOpen;
  const canResubmit = current?.status === "DECLINED"; // lapsed ones were swept above
  // Still in the queue (with the lead or finance), untouched by a reviewer, and
  // the window is still open. The review is the other bound: an admin acting on
  // it closes editing early, whatever the clock says.
  // A department that has already paid its part freezes the request too.
  const canEdit =
    (current?.status === "SUBMITTED" || current?.status === "WITH_LEAD") &&
    filingOpen &&
    !anyPartPaid(current.parts);
  const blocking = canFileFresh
    ? await inFlightSubmission(prisma, me.id)
    : null;

  const snapshot =
    (canFileFresh && !blocking) || canResubmit || canEdit
      ? await pullLedgerSnapshot(prisma, me.id)
      : null;

  // Paid by the hour? Then the form shows the Freshlog hours this filing would
  // bill instead of a salary box — worked out exactly as the submit action
  // will (lib/hoursBilling.ts), against everything already billed except this
  // request's own lines. `hoursBlocked` replaces the form with the reason.
  let hoursPreview: HoursView | undefined;
  let hoursBlocked: string | null = null;
  if (snapshot) {
    const source = await hoursSourceFor(prisma, me, period);
    if (source.state === "blocked") hoursBlocked = source.reason;
    if (source.state === "hourly") {
      try {
        const bill = await billFor(prisma, {
          userId: me.id,
          mentor: source.mentor,
          excludeSubmissionId: canResubmit || canEdit ? current!.id : null,
        });
        if (bill.salary < 0) {
          hoursBlocked = `Corrections to sessions you were already paid for come to more than your new hours this month (${formatMoney(bill.salary)}). Tell finance — this one is settled by hand.`;
        } else {
          // The month's missed sessions ride along to be shown apart; the
          // bill above has none of them in it.
          hoursPreview = {
            ...hoursViewOfBill(bill),
            missed: missedViewOf(source.mentor, period),
          };
        }
      } catch (e) {
        console.error("[payroll] hours preview failed", e);
        hoursBlocked =
          "Your Freshlog hours don't add up against what was already paid, so this can't be filed. Tell finance.";
      }
    }
  }

  // The filer may ask for a change to an hours salary while the request is
  // on the desk of whoever decides it (lib/hoursAdjust.ts openForAdjustment)
  // and nothing is already waiting.
  const hoursAdjustable =
    current?.hoursPay &&
    !current.hoursAdjustments.some((a) => a.status === "PENDING") &&
    openForAdjustment(
      current.status,
      await adjustmentDeciders(prisma, { userId: me.id, parts: current.parts }),
    );

  return {
    period,
    filingWindow,
    filingOpen,
    current,
    history,
    latest,
    payDepartments,
    needsDetails,
    filingAgain,
    canFileFresh,
    canResubmit,
    canEdit,
    blocking,
    snapshot,
    hoursPreview,
    hoursBlocked,
    hoursAdjustable,
  };
}
