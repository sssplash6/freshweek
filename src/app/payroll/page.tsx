import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { assertApproved } from "@/lib/approval";
import { prisma } from "@/lib/prisma";
import { BackLink } from "@/app/_components/BackLink";
import { PaymentDetailsPrompt } from "./_components/PaymentDetailsPrompt";
import { formatDateTimeTz, formatYmd, toYmd } from "@/lib/dates";
import { PENALTY_LABEL } from "@/lib/penalties";
import {
  canReadPayrollWhileClosed,
  canSeeAllPayroll,
  ensureCurrentPeriod,
  expireLapsedSubmissions,
  filingWindowState,
  filingWindowStateFor,
  formatTashkent,
  heldOpenUntil,
  inFlightSubmission,
  pullLedgerSnapshot,
  reconcilePayrollReminders,
  submissionNeedingPaymentDetails,
} from "@/lib/payroll";
import {
  paymentDetailLines,
  paymentSummary,
  payrollEventLabel,
  payrollMonthName,
  parsePaymentDetails,
  payrollPeriodLabel,
  isPayrollOpenFor,
  isPayrollRolloutTester,
  payrollFilingsAllowed,
  PAYROLL_STATUS_BADGE,
  PAYROLL_STATUS_LABEL,
} from "@/lib/payrollTypes";
import { formatMoney } from "@/lib/penalties";
import { approvingLeadsFor } from "@/lib/payrollApproval";
import { approverFor } from "@/lib/payrollDesk";
import {
  anyPartPaid,
  filesSplit,
  partAmount,
  payDepartmentsFor,
  splitLine,
} from "@/lib/payrollParts";
import { PayrollComingSoon } from "./_components/PayrollComingSoon";
import { PART_VIEW_SELECT, partViews } from "./_components/partViews";
import { PayrollForm } from "./_components/PayrollForm";
import type { HoursView } from "./_components/HoursBreakdown";
import { AskHoursChange } from "./_components/HoursChangeForms";
import { billFor, hoursSourceFor } from "@/lib/hoursBilling";
import { adjustmentDeciders, openForAdjustment } from "@/lib/hoursAdjust";
import { freshlogConfigured } from "@/lib/freshlog/client";
import { HOURS_VIEW_SELECT, hoursViewOf, hoursViewOfBill, missedViewOf } from "@/lib/hoursViews";
import type { LedgerLineView } from "./_components/LedgerBreakdown";
import { EditableSubmission } from "./_components/EditableSubmission";
import {
  SubmissionView,
  type SubmissionViewModel,
} from "./_components/SubmissionView";

export const metadata: Metadata = { title: "Payroll" };

/**
 * The employee's payroll home: file this month's pay request (or refile after
 * a decline), watch it move through review, and reach every past invoice.
 *
 * One request per calendar month, and filing is only open for a four-day
 * window — the last three days of the month plus the 1st of the next one (see
 * periodBoundsFor). Outside it this page says when the window opens or that it
 * closed, rather than showing a form the action would only reject. Missing the
 * window carries no penalty: the next month's snapshot sweeps up whatever is
 * still unpaid.
 *
 * One month at a time can be held open past its cutoff for everybody
 * (PAYROLL_HELD_OPEN), and while it is, it stays the month this page files
 * against — with a notice, because a form that outlives its own deadline
 * otherwise looks like a bug.
 */
export default async function PayrollPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/signin");
  await assertApproved(session.user);
  // Closed: bail before the sweeps so nothing expires or emails while shut.
  // Anyone who reads payroll while closed (an admin, an observer) is pointed
  // on to the panel, the one payroll surface that stays readable — this page
  // has nothing to offer them, since there is no filing to do.
  if (!isPayrollOpenFor(session.user.email)) {
    return (
      <PayrollComingSoon
        panelLink={canReadPayrollWhileClosed(session.user.email)}
      />
    );
  }

  const me = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: {
      id: true,
      name: true,
      email: true,
      freshlogEmail: true,
      memberships: { select: { id: true }, take: 1 },
    },
  });
  if (!me) redirect("/signin");
  if (me.memberships.length === 0) redirect("/onboarding");

  // The lazy sweeps every payroll surface runs before reading: lapse dead
  // decline windows, and fire the once-per-period filing reminder when due.
  const now = new Date();
  await expireLapsedSubmissions(now);
  await reconcilePayrollReminders(now);
  const period = await ensureCurrentPeriod(prisma, now);
  const label = payrollPeriodLabel(period.year, period.month);
  // Where we are in the filing window. Everything the page offers to DO keys
  // off this; the server action re-checks it, so this only decides what is
  // worth showing.
  const filingWindow = filingWindowStateFor(me.email, period, now);
  const filingOpen = filingWindow === "OPEN";
  // Held open by hand (PAYROLL_HELD_OPEN): the month closes when the hold
  // ends, not on its stored cutoff, so that is the date this page names.
  const heldUntil = heldOpenUntil(period, now);
  const heldUntilLabel = heldUntil && formatTashkent(heldUntil);
  const closesLabel = formatTashkent(period.filingClosesAt);
  // A rollout tester is inside the window by definition (see
  // filingWindowStateFor). Say so where it would otherwise look like the
  // window simply isn't working — filing on the 25th when the card elsewhere
  // says the window opens on the 29th needs an explanation on the page, not
  // just in the code.
  const windowBypassed =
    isPayrollRolloutTester(me.email) &&
    filingWindowState(period, now) !== "OPEN";
  // The window's closing day falls in the FOLLOWING month, so name that month
  // in the copy — "the 1st" on its own reads as this month's. December wraps.
  const nextMonthName = payrollMonthName(period.month === 12 ? 1 : period.month + 1);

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
        select: { departmentId: true, salary: true, carriesLedger: true, carriesHours: true },
      },
    },
  });

  // The departments that pay this person. Two or more and the form asks for a
  // salary from each, and the request is split by department (PayrollPart).
  const payDepartments = await payDepartmentsFor(prisma, me.id);
  const formDepartments = filesSplit(payDepartments)
    ? payDepartments.map((d) => ({
        id: d.id,
        name: d.name,
        approver: approverFor(me.id, d.approverIds),
      }))
    : undefined;
  /** A filed request's split, as the form's starting values. */
  const partsPrefill = (
    parts: {
      departmentId: string | null;
      salary: number;
      carriesLedger: boolean;
      carriesHours: boolean;
    }[],
  ) => ({
    salaries: Object.fromEntries(
      parts.flatMap((p) => (p.departmentId ? [[p.departmentId, p.salary]] : [])),
    ) as Record<string, number>,
    ledgerDepartmentId:
      parts.find((p) => p.carriesLedger)?.departmentId ?? null,
    hoursDepartmentId:
      parts.find((p) => p.carriesHours)?.departmentId ?? null,
  });

  const prefill = {
    baseSalary: latest?.baseSalary ?? null,
    ...(latest ? { parts: partsPrefill(latest.parts) } : {}),
    // A first-time filer has no previous method to copy. The team is
    // Tashkent-based and most people are paid in cash there, so that is the
    // one that needs changing least often — and it is the value the old CASH
    // enum member migrated onto, so returning filers land where they were.
    method: latest?.paymentMethod ?? ("CASH_UZBEKISTAN" as const),
    details: parsePaymentDetails(latest?.paymentDetails),
  };

  // A request filed before the card/bank fields existed has nothing finance
  // can pay from, and the filer has no way to know. Ask, here and on the
  // dashboard, until it's answered.
  const needsDetails = await submissionNeedingPaymentDetails(session.user.id);

  // Allowed another request this month, and the last one is paid: the form
  // opens again below the paid request. The action re-checks all of it.
  const filingAgain =
    current?.status === "PROCESSED" &&
    current.filing < payrollFilingsAllowed(me.email, period);
  const nextRequest = filingAgain ? requestName(current.filing + 1) : null;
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
  const blocking = canFileFresh ? await inFlightSubmission(prisma, me.id) : null;

  const dateOf = (d: Date) => formatYmd(toYmd(d), period.year);
  const snapshot =
    (canFileFresh && !blocking) || canResubmit || canEdit
      ? await pullLedgerSnapshot(prisma, me.id).then((s) => ({
          bonuses: s.bonusLines.map((l) => ({
            id: l.bonusId,
            label: "Bonus",
            dateLabel: dateOf(l.awardedAt),
            note: l.note,
            amount: l.amount,
          })),
          fines: s.fineLines.map((l) => ({
            id: l.penaltyId,
            label: PENALTY_LABEL[l.type],
            dateLabel: dateOf(l.issuedAt),
            note: l.note,
            amount: l.amount,
          })),
          bonusesTotal: s.bonusesTotal,
          finesTotal: s.finesTotal,
        }))
      : null;

  // Who gets the request first, for the line beside Submit. A split request
  // answers per department instead (`formDepartments`).
  const approver =
    snapshot && !formDepartments
      ? approverFor(me.id, (await approvingLeadsFor(prisma, me.id)).map((l) => l.id))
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
          hoursPreview = { ...hoursViewOfBill(bill), missed: missedViewOf(source.mentor, period) };
        }
      } catch (e) {
        console.error("[payroll] hours preview failed", e);
        hoursBlocked =
          "Your Freshlog hours don't add up against what was already paid, so this can't be filed. Tell finance.";
      }
    }
  }

  // The last decline's note, for the reopened form's banner.
  const declineNote =
    canResubmit && current
      ? (current.events.findLast((e) => e.toStatus === "DECLINED")?.note ?? null)
      : null;

  // When a blocked request has to be in by. The notice stands where the form
  // would be, and the form is what normally says it.
  const blockedUntil =
    canResubmit && current?.resubmitDeadline
      ? `Resubmit by ${formatTashkent(current.resubmitDeadline)}.`
      : closesLabel && now < period.filingClosesAt
        ? `Filing closes ${closesLabel}.`
        : `${label} is being held open, so you can still file it once this is sorted out.`;

  // Where each department's part stands, for the banners of a split request.
  const partLines = current
    ? current.parts.map((p) => ({
        departmentName: p.departmentName,
        amount: partAmount(p, current.parts, current.netTotal),
        approved: p.approvedAt !== null,
        paid: p.paidAt !== null,
      }))
    : [];
  const listOf = (lines: { departmentName: string; amount: number }[]) =>
    splitLine(lines, lines.map((l) => l.amount), formatMoney);
  const splitBanner =
    current && partLines.length > 0
      ? current.status === "WITH_LEAD"
        ? {
            tone: "border-amber-200 bg-amber-50 text-amber-800",
            text: `Split by department — each department's lead approves their own part.${
              partLines.some((l) => l.approved)
                ? ` Approved: ${listOf(partLines.filter((l) => l.approved))}.`
                : ""
            } Waiting on: ${listOf(partLines.filter((l) => !l.approved))}.`,
          }
        : (current.status === "SUBMITTED" || current.status === "APPROVED_BY_ADMIN") &&
            partLines.some((l) => l.paid)
          ? {
              tone: "border-brand/30 bg-brand-soft text-brand",
              text: `Partly paid — ${listOf(partLines.filter((l) => l.paid))} is paid. Still to come: ${listOf(partLines.filter((l) => !l.paid))}.`,
            }
          : current.status === "SUBMITTED"
            ? {
                tone: "border-brand/30 bg-brand-soft text-brand",
                text: `Approved by every department. Each department's lead pays their own part (or finance does): ${listOf(partLines)}. You'll get a notification as each one arrives.`,
              }
            : null
      : null;

  const view: SubmissionViewModel | null =
    current && !canResubmit
      ? {
          id: current.id,
          status: current.status,
          banner: splitBanner ??
            (current.status === "WITH_LEAD"
              ? {
                  tone: "border-amber-200 bg-amber-50 text-amber-800",
                  text: `With your department lead for approval — finance sees it once they pass it on.${
                    filingOpen
                      ? ""
                      : " Filing is closed, so it stands exactly as filed; your lead can send it back if something needs changing."
                  }`,
                }
              : current.status === "SUBMITTED"
              ? {
                  tone: "border-brand/30 bg-brand-soft text-brand",
                  // Editing follows the filing window, so say so here rather
                  // than letting the Edit button quietly go missing.
                  text: `With finance for payment — you'll get a notification when it moves.${
                    filingOpen
                      ? ""
                      : " Filing is closed, so it stands exactly as filed; finance can send it back if something needs changing."
                  }`,
                }
              : current.status === "APPROVED_BY_ADMIN"
                ? {
                    tone: "border-accent/40 bg-accent-soft text-accent-ink",
                    text: "Approved — with finance for payment.",
                  }
                : current.status === "PROCESSED"
                  ? {
                      tone: "border-green-200 bg-green-50/60 text-green-800",
                      text: `Paid out${current.processedAt ? ` · ${formatDateTimeTz(current.processedAt)}` : ""}. The fine deduction was recorded on your ledger.`,
                    }
                  : current.status === "EXPIRED"
                    ? {
                        tone: "border-line bg-canvas text-muted-fg",
                        text: "The resubmit window lapsed. No penalty — file again in next month's cycle; anything unpaid rolls into that snapshot automatically.",
                      }
                    : null),
          baseSalary: current.baseSalary,
          bonusesTotal: current.bonusesTotal,
          finesTotal: current.finesTotal,
          expensesTotalCents: current.expensesTotalCents,
          netTotal: current.netTotal,
          bonuses: current.bonusLines.map(
            (l): LedgerLineView => ({
              id: l.id,
              label: "Bonus",
              dateLabel: dateOf(l.awardedAt),
              note: l.note,
              amount: l.amount,
            }),
          ),
          fines: current.fineLines.map(
            (l): LedgerLineView => ({
              id: l.id,
              label: PENALTY_LABEL[l.type],
              dateLabel: dateOf(l.issuedAt),
              note: l.note,
              amount: l.amount,
            }),
          ),
          expenses: current.expenses,
          paymentLine: paymentSummary(
            current.paymentMethod,
            parsePaymentDetails(current.paymentDetails),
          ),
          // Unmasked: both of these screens live behind the app's own auth, and
          // the payment is made from one of them. Only the emailed PDF masks.
          paymentDetails: paymentDetailLines(
            current.paymentMethod,
            parsePaymentDetails(current.paymentDetails),
          ),
          events: current.events.map((e) => ({
            id: e.id,
            label: payrollEventLabel(e.fromStatus, e.toStatus, e.partAction),
            actorName: e.actor ? (e.actor.name ?? e.actor.email ?? null) : null,
            dateLabel: formatDateTimeTz(e.createdAt),
            note: e.note,
          })),
          parts: partViews(current.parts, current.netTotal, {
            formatDate: formatDateTimeTz,
          }),
          statusLabel:
            current.status !== "PROCESSED" && anyPartPaid(current.parts)
              ? "Partly paid"
              : undefined,
          hours: hoursViewOf(current),
        }
      : null;
  // The line under the title. An hours salary can't be typed, so it must not
  // ask for one above the hours form or a request filed by the hour. When
  // filing is blocked, or there is neither a form nor a request (Freshlog
  // hasn't been asked), it covers both kinds of pay.
  const intro =
    hoursPreview || current?.hoursPay
      ? "One pay request per calendar month. Your Freshlog hours, bonuses and fines are pulled in automatically, you add expenses."
      : hoursBlocked || (!snapshot && !current)
        ? "One pay request per calendar month. Bonuses and fines are pulled in automatically. If you're paid by the hour, your salary comes from your Freshlog hours; otherwise you type it."
        : "One pay request per calendar month — your bonuses and fines are pulled in automatically, you add salary and expenses.";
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
  const hoursAction =
    current && hoursAdjustable ? (
      <AskHoursChange submissionId={current.id} />
    ) : undefined;

  return (
    <div className="page-wrap">
      <header className="page-head">
        <div>
          <h1 className="page-title">Payroll</h1>
          <p className="mt-1 text-sm text-muted-fg">{intro}</p>
        </div>
        <BackLink href="/dashboard" label="Dashboard" />
      </header>

      {needsDetails && (
        <PaymentDetailsPrompt
          pending={{
            submissionId: needsDetails.id,
            method: needsDetails.method,
            details: needsDetails.details,
            periodLabel: needsDetails.periodLabel,
          }}
        />
      )}

      {/* One link, not three. The reviewer stages and the register merged
          into /payroll/panel, where the verbs on a row come from the viewer's
          role — so there is no longer a URL per audience to choose between,
          and this can be gated once on "may see payroll money at all". */}
      {canSeeAllPayroll(me.email) && (
        <div className="-mt-2 mb-5 flex flex-wrap gap-2">
          <Link
            href="/payroll/panel"
            className="whitespace-nowrap rounded-full border border-line bg-surface px-4 py-2 text-sm font-semibold text-brand transition hover:bg-canvas"
          >
            Payroll panel
          </Link>
          <Link
            href="/payroll/stats"
            className="whitespace-nowrap rounded-full border border-line bg-surface px-4 py-2 text-sm font-semibold text-brand transition hover:bg-canvas"
          >
            Stats
          </Link>
          {freshlogConfigured() && (
            <Link
              href="/payroll/hours"
              className="whitespace-nowrap rounded-full border border-line bg-surface px-4 py-2 text-sm font-semibold text-brand transition hover:bg-canvas"
            >
              Freshlog hours
            </Link>
          )}
        </div>
      )}

      {/* The month is past its cutoff and the form is still here. Say why, or
          it reads as the window having failed — and say when it ends. */}
      {heldUntilLabel && (
        <div className="mb-5 panel">
          <p className="text-sm font-semibold text-ink">
            {`${label} is being held open`}
          </p>
          <p className="mt-1 text-sm text-muted-fg">
            {`Filing for ${label} normally runs ${formatTashkent(period.filingOpensAt)} to ${formatTashkent(period.filingClosesAt)}. It's open to everyone as an exception until ${nextMonthName}'s filing opens on ${heldUntilLabel}.`}
          </p>
        </div>
      )}

      {/* Filing is normally shut outside the window; it's open here because
          this account is on the restricted-rollout allowlist. Announce it —
          otherwise filing mid-month looks like the window is broken. */}
      {windowBypassed && (
        <div className="mb-5 panel">
          <p className="text-sm font-semibold text-ink">
            Filing is open to you early
          </p>
          <p className="mt-1 text-sm text-muted-fg">
            {`Payroll is in a restricted rollout, so the filing window doesn't apply to your account yet — you can file ${label} now to try it out. For everyone else the window is ${formatTashkent(period.filingOpensAt)} to ${formatTashkent(period.filingClosesAt)}, and it will apply to you too once the rollout opens up.`}
          </p>
        </div>
      )}

      {/* No `resubmitDeadline` check: a decline inside a held-open month is
          given none (resubmitWindowFor), and the form is what the person needs
          most in exactly that case. */}
      {hoursBlocked && (canResubmit || canEdit || (canFileFresh && !blocking)) && (
        <section className="mb-5 rounded-xl bg-amber-50 p-4 sm:p-5">
          <h2 className="text-sm font-semibold text-amber-800">
            {`Your ${label} request can't be filed right now`}
          </h2>
          <p className="mt-1 text-sm text-amber-800">{`${hoursBlocked} ${blockedUntil}`}</p>
        </section>
      )}

      {canResubmit && snapshot && current && !hoursBlocked && (
        <PayrollForm
          periodLabel={label}
          closesLabel={closesLabel}
          heldUntilLabel={heldUntilLabel}
          snapshot={snapshot}
          prefill={{
            baseSalary: current.baseSalary,
            method: current.paymentMethod,
            details: parsePaymentDetails(current.paymentDetails),
            expenses: current.expenses.map((e) => ({
              id: e.id,
              label: e.label,
              amountCents: e.amountCents,
              receiptName: e.receipt?.filename ?? null,
            })),
            parts: partsPrefill(current.parts),
          }}
          departments={formDepartments}
          hours={hoursPreview}
          approver={approver}
          mode={{
            kind: "refile",
            deadlineIso: current.resubmitDeadline?.toISOString() ?? null,
            deadlineLabel: current.resubmitDeadline
              ? formatTashkent(current.resubmitDeadline)
              : null,
            note: declineNote,
          }}
        />
      )}

      {view && (!canEdit || hoursBlocked) && current && (
        <SubmissionView
          heading={`Your ${current.filing > 1 ? `${requestName(current.filing)} ` : ""}${label} request`}
          view={view}
          hoursAction={hoursAction}
        />
      )}

      {/* The one place a month takes a second request. Say why it is here,
          and what goes in it, before the form. */}
      {canFileFresh && nextRequest && (
        <section className="mt-5 mb-5 panel">
          <p className="text-sm font-semibold text-ink">
            {`You can file a ${nextRequest} ${label} request`}
          </p>
          <p className="mt-1 text-sm text-muted-fg">
            {`Your ${label} request above is paid. This one is for the pay it didn't cover, such as your other department's salary. Leave out anything already paid. Bonuses and fines that request already settled aren't counted again.`}
          </p>
        </section>
      )}

      {canEdit && view && snapshot && current && !hoursBlocked && (
        <EditableSubmission
          heading={`Your ${current.filing > 1 ? `${requestName(current.filing)} ` : ""}${label} request`}
          view={view}
          hoursAction={hoursAction}
          form={
            <PayrollForm
              periodLabel={label}
              closesLabel={closesLabel}
              heldUntilLabel={heldUntilLabel}
              snapshot={snapshot}
              prefill={{
                baseSalary: current.baseSalary,
                method: current.paymentMethod,
                details: parsePaymentDetails(current.paymentDetails),
                expenses: current.expenses.map((e) => ({
                  id: e.id,
                  label: e.label,
                  amountCents: e.amountCents,
                  receiptName: e.receipt?.filename ?? null,
                })),
                parts: partsPrefill(current.parts),
              }}
              mode={{ kind: "edit" }}
              departments={formDepartments}
              hours={hoursPreview}
              approver={approver}
            />
          }
        />
      )}

      {canFileFresh && blocking && (
        <section className="sec">
          <div className="sec-head"><h2>
            {label} filing is waiting on your last request
          </h2>
          <p className="mt-1 text-sm text-muted-fg">
            Your {payrollMonthName(blocking.period.month)} pay request is still
            in review (
            <span className="font-medium text-ink">
              {PAYROLL_STATUS_LABEL[blocking.status]}
            </span>
            ). Filing for {label} unlocks the moment it&rsquo;s processed —
            otherwise the same bonuses and fines would land in two invoices.
          </p></div>
        </section>
      )}

      {canFileFresh && !blocking && snapshot && !hoursBlocked && (
        <PayrollForm
          periodLabel={nextRequest ? `${label} (${nextRequest} request)` : label}
          closesLabel={closesLabel}
          heldUntilLabel={heldUntilLabel}
          snapshot={snapshot}
          // Last time's salary is what the paid request already covered, so a
          // further request starts with only the payment details filled in.
          prefill={nextRequest ? { ...prefill, baseSalary: null, parts: undefined } : prefill}
          mode={{ kind: "file" }}
          departments={formDepartments}
          hours={hoursPreview}
          approver={approver}
        />
      )}

      {!current && filingWindow === "BEFORE" && (
        <section className="sec">
          <div className="sec-head"><h2>
            {label} filing opens {formatTashkent(period.filingOpensAt)}
          </h2>
          <p className="mt-1 text-sm text-muted-fg">
            {`The window is the last three days of ${payrollMonthName(period.month)} plus the 1st of ${nextMonthName} — open until ${formatTashkent(period.filingClosesAt)}. Your request snapshots the whole month's bonuses and fines, so it's filed once the month is nearly over. You'll get a reminder the morning it opens.`}
          </p></div>
        </section>
      )}

      {!current && filingWindow === "CLOSED" && (
        <section className="sec">
          <div className="sec-head"><h2>
            {label} filing has closed
          </h2>
          <p className="mt-1 text-sm text-muted-fg">
            Filing closed {formatTashkent(period.filingClosesAt)}. No penalty —
            you&rsquo;ll simply file in next month&rsquo;s cycle, and anything
            unpaid (bonuses, fines) rolls into that snapshot automatically.
          </p></div>
        </section>
      )}

      {history.length > 0 && (
        <section className="sec">
          <div className="sec-head"><h2>
            Past requests
          </h2></div>
          <ul className="flex flex-col">
            {history.map((h) => (
              <li
                key={h.id}
                className="flex flex-wrap items-center justify-between gap-3 border-t border-line py-2 first:border-t-0 first:pt-0"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <span className="text-sm font-medium text-ink">
                    {payrollPeriodLabel(h.period.year, h.period.month)}
                    {/* A month with more than one request names which. */}
                    {(h.filing > 1 || h.periodId === period.id) &&
                      ` · ${requestName(h.filing)} request`}
                  </span>
                  <span
                    className={`shrink-0 text-xs font-semibold ${PAYROLL_STATUS_BADGE[h.status]}`}
                  >
                    {PAYROLL_STATUS_LABEL[h.status]}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  <span className="text-sm font-semibold tabular-nums text-ink">
                    {formatMoney(h.netTotal)}
                  </span>
                  <a
                    href={`/payroll/submissions/${h.id}/pdf`}
                    target="_blank"
                    rel="noreferrer"
                    className="whitespace-nowrap rounded-full border border-line px-3 py-1.5 text-xs font-semibold text-brand transition hover:bg-canvas"
                  >
                    PDF ↗
                  </a>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** "first", "second", … for a month's requests. */
function requestName(filing: number): string {
  return (
    ["first", "second", "third", "fourth", "fifth"][filing - 1] ?? `${filing}th`
  );
}
