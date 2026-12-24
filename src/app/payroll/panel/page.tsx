import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { assertApproved } from "@/lib/approval";
import { resolveAvatar } from "@/lib/avatar";
import { departmentLine } from "@/lib/team";
import { formatDateTimeTz } from "@/lib/dates";
import { formatMoney, PENALTY_LABEL } from "@/lib/penalties";
import { BackLink } from "@/app/_components/BackLink";
import {
  canReadPayrollWhileClosed,
  canSeeAllPayroll,
  isPayrollAdmin,
  formatTashkent,
  isFinance,
} from "@/lib/payroll";
import {
  adjustmentsForFinance,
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
import {
  parsePaymentDetails,
  paymentDetailLines,
  paymentSummary,
  payrollPeriodLabel,
  isHeldOpenPeriod,
  isPayrollOpenFor,
  PAYROLL_METHOD_LABEL,
  PAYROLL_STATUS_BADGE,
  PAYROLL_STATUS_LABEL,
} from "@/lib/payrollTypes";
import { PayrollComingSoon } from "../_components/PayrollComingSoon";
import {
  bonusLineViews,
  eventViews,
  fineLineViews,
} from "../_components/lineViews";
import {
  PanelBoard,
  type PanelBoardItem,
  type PanelBoardSummary,
} from "../_components/PanelBoard";
import { BatchPayBar } from "../_components/BatchPayBar";
import { RowTickSpacer } from "../_components/PaySelection";
import {
  sizeFlag,
  waitingFlag,
  type PanelFlag,
} from "../_components/PanelFlags";
import {
  PanelRowShell,
  type PanelRowSummary,
} from "../_components/PanelRowShell";
import { PanelSummary, type PanelStat } from "../_components/PanelSummary";
import { SubmissionDetail } from "../_components/SubmissionDetail";
import { DecideHoursChange } from "../_components/HoursChangeForms";
import { hoursViewOf } from "@/lib/hoursViews";
import { partViews } from "../_components/partViews";
import { partAmount, splitLine } from "@/lib/payrollParts";
import { FinanceRow } from "./FinanceRow";
// The two ways to read the same month, shared with the three redirects that
// land here so they cannot name a view this page does not have.
import { type PanelView } from "./redirects";
import { SheetTable } from "./SheetTable";

export const metadata: Metadata = { title: "Payroll panel" };

/**
 * The one reviewer panel: a month of pay requests, read either as a queue of
 * expandable rows or as the finance team's register, with one period selector
 * and one summary strip over both.
 *
 * It replaces /payroll/review, /payroll/finance and /payroll/sheet, which
 * showed overlapping slices of the same rows to overlapping audiences and each
 * wrote out their own month picker. Those three URLs now redirect here.
 *
 * WHICH VERBS A ROW OFFERS COMES FROM THE VIEWER'S ROLE, NEVER FROM THE URL.
 * The role flags are computed once, below, and passed down; a row is wrapped
 * in FinanceRow only when it is awaiting payment AND the viewer is the
 * reviewer, and is otherwise the bare read-only shell. No component re-derives
 * a permission from a status, and every action re-checks its own role server
 * side regardless — what is rendered here is never what makes a move legal.
 *
 * The period is the only thing the queue keeps in the URL besides the view,
 * because it changes which rows are fetched. Everything else a reviewer does
 * to the queue (status, search, department, order) happens in
 * the browser over rows already on the page, so working down a month never
 * reloads it under them.
 */
export default async function PayrollPanelPage({
  searchParams,
}: {
  searchParams: Promise<{ p?: string; view?: string }>;
}) {
  const session = await auth();
  if (!session?.user?.id) redirect("/signin");
  await assertApproved(session.user);
  /**
   * Closed payroll: everyone gets the coming-soon screen employees do — except
   * a global admin or a payroll observer, who keep this panel as a read-only
   * record (see canReadPayrollWhileClosed). The reviewer does NOT: paying is
   * exactly what closing payroll stops, so a reviewer with no verbs left has
   * nothing to be here for, and letting them in would only look like the
   * switch had failed.
   */
  const payrollOpen = isPayrollOpenFor(session.user.email);
  if (!payrollOpen && !canReadPayrollWhileClosed(session.user.email)) {
    return <PayrollComingSoon />;
  }
  // Reading the panel is for everyone who reviews money — both stages, global
  // admins, and payroll observers, who read and nothing more. Acting on a row
  // is narrower, and decided per row below.
  if (!canSeeAllPayroll(session.user.email)) redirect("/dashboard");

  /**
   * The viewer's roles, worked out exactly once for the whole page.
   *
   *   canPay     — the reviewer's pay/decline, matching `requireFinance` in
   *                ../finance/actions.ts. A global admin who is not the
   *                reviewer gets no verbs here: they read every row on the
   *                page and can move none of them.
   *   canRecord  — recording a settled figure on the register. The reviewer or
   *                a global admin, the same test `requireSheetEditor` in
   *                ../sheet/actions.ts applies: deciding a request and writing
   *                down what settled it are different jobs. A payroll observer
   *                is neither, so the register stays read-only for them too —
   *                the one power they hold is opening this page.
   *
   * Both are copies of a server-side guard, for deciding what to draw. Neither
   * is the guard.
   */
  // While payroll is closed the panel is strictly a record: both flags go
  // false for everyone, because every action behind them refuses anyway and a
  // button that throws is worse than no button.
  const canPay = payrollOpen && isFinance(session.user.email);
  const canRecord = payrollOpen && (canPay || isPayrollAdmin(session.user.email));

  const now = new Date();
  const { p, view: viewParam } = await searchParams;
  const month = await loadPanelMonth(p, now);
  const { periods, selected, periodClosed, submissions, unfiled } = month;
  const { toPay, paid, toPaySources, toPayTotal, paidTotal, monthTotal } = month;
  const { carryOver, median, queue } = month;
  const view: PanelView = viewParam === "sheet" ? "sheet" : "queue";

  const label = payrollPeriodLabel(selected.year, selected.month);
  const periodKey = periodKeyOf(selected);
  const heldOpen = isHeldOpenPeriod(selected);

  /** Every link on the page: pick a month, or a view, and keep the other. */
  const hrefFor = (key: string, to: PanelView) =>
    `/payroll/panel?p=${key}${to === "sheet" ? "&view=sheet" : ""}`;

  const nameOf = (s: PanelSubmission) => s.user.name ?? s.user.email ?? "—";

  /**
   * The month at a glance, for the register. The queue builds its own copy of
   * this strip inside the board (see `boardSummary` below): there the figures
   * follow the filters, so narrowing to a department shows that department's
   * money, and only the board knows what the filters left on screen. The sheet
   * has no filters, so its strip is this one, computed once here.
   */
  const stats: PanelStat[] = [
    {
      label: "To pay",
      value: formatMoney(toPayTotal),
      hint:
        toPay.length > 0
          ? `${toPay.length} ${toPay.length === 1 ? "request" : "requests"} · ${toPaySources} ${toPaySources === 1 ? "source" : "sources"}`
          : "Nothing on that desk",
      tone: toPay.length > 0 ? "brand" : "muted",
    },
    {
      label: "Paid",
      value: formatMoney(paidTotal),
      hint: `${paid.length} ${paid.length === 1 ? "request" : "requests"} settled`,
      tone: paid.length > 0 ? "brand" : "muted",
    },
    {
      label: `${label} total`,
      value: formatMoney(monthTotal),
      hint: `${submissions.length} filed · ${paid.length} paid`,
      tone: "ink",
    },
    {
      label: "Not filed",
      value: String(unfiled.length),
      hint: heldOpen
        ? "Filing held open — no cutoff"
        : `Filing ${periodClosed ? "closed" : "closes"} ${formatTashkent(selected.filingClosesAt)}`,
      tone: "muted",
    },
  ];

  // A change to an hours salary that only finance can decide (the filer has no
  // other lead, or is the lead): the form shows on that row for the reviewer.
  const decidableAdjustment: Awaited<ReturnType<typeof adjustmentsForFinance>> =
    canPay
      ? await adjustmentsForFinance(submissions, session.user.id)
      : new Map();

  const items: PanelBoardItem[] = queue.map((s) => {
    const av = resolveAvatar(s.user.avatar, s.user.email ?? s.user.id);
    const handedOver = approvedAt(s.events);
    /**
     * Whose clock is running on this row, and since when. A filed request has
     * been on the reviewer's desk since it was filed; a legacy approved one
     * since the hand-off that put it there. Anything else is decided, and
     * nobody is waiting on it.
     */
    const waitingSince =
      s.status === "SUBMITTED" || s.status === "WITH_LEAD"
        ? s.lastSubmittedAt
        : s.status === "APPROVED_BY_ADMIN"
          ? handedOver
          : null;

    // A split request is approved and paid a department at a time; say which
    // department it is waiting on rather than "their lead".
    const priced = s.parts.map((p) => ({
      ...p,
      amount: partAmount(p, s.parts, s.netTotal),
    }));
    const line = (parts: typeof priced) =>
      splitLine(parts, parts.map((p) => p.amount), formatMoney);
    const paidOut = paidSoFar(s);
    const partlyPaid = paidOut > 0;
    const metaLine =
      s.status === "WITH_LEAD" && priced.length > 0
        ? `${s.lastSubmittedAt ? `Filed ${formatDateTimeTz(s.lastSubmittedAt)} · ` : ""}waiting on the lead of ${line(priced.filter((p) => p.approvedAt === null))}`
        : partlyPaid
        ? `${line(priced.filter((p) => p.paidAt === null))} still to pay`
        : s.status === "WITH_LEAD"
        ? `${s.lastSubmittedAt ? `Filed ${formatDateTimeTz(s.lastSubmittedAt)} · ` : ""}waiting on their department lead`
        : s.status === "DECLINED" && s.resubmitDeadline
        ? `Resubmit by ${formatTashkent(s.resubmitDeadline)}${s.graceDayUsed ? " · grace day" : ""}`
        : // Declined inside a held-open month, so it carries no deadline —
          // saying when it was filed instead would hide that it is waiting on
          // the filer, with nothing counting down.
          s.status === "DECLINED" && heldOpen
          ? "Resubmit — no deadline while the month is held open"
          : s.status === "PROCESSED" && s.processedAt
          ? `Paid ${formatDateTimeTz(s.processedAt)}`
          : s.status === "APPROVED_BY_ADMIN" && handedOver
            ? `Approved ${formatDateTimeTz(handedOver)}`
            : s.lastSubmittedAt
              ? `Filed ${formatDateTimeTz(s.lastSubmittedAt)}`
              : null;

    const flags = [
      waitingFlag(waitingSince, now),
      sizeFlag(s.netTotal, median),
      ...hoursFlags(s),
    ].filter((f): f is PanelFlag => f !== null);

    // One summary shape for all three row kinds. The merged queue mixes
    // statuses AND payment sources in one list, so every row carries both
    // badges — on the two panels this replaces, each showed only the one its
    // single-purpose list did not already imply.
    const summary: PanelRowSummary = {
      name: nameOf(s),
      deptLine: departmentLine(s.user.memberships),
      emoji: av.emoji,
      bg: av.bg,
      metaLine,
      netLabel: formatMoney(s.netTotal),
      flags,
      statusLabel: partlyPaid ? "Partly paid" : PAYROLL_STATUS_LABEL[s.status],
      statusBadge: PAYROLL_STATUS_BADGE[s.status],
      sourceLabel: PAYROLL_METHOD_LABEL[s.paymentMethod],
    };

    const detail = (
      <SubmissionDetail
        view={{
          id: s.id,
          baseSalary: s.baseSalary,
          bonusesTotal: s.bonusesTotal,
          finesTotal: s.finesTotal,
          expensesTotalCents: s.expensesTotalCents,
          netTotal: s.netTotal,
          bonuses: bonusLineViews(s.bonusLines, selected.year),
          fines: fineLineViews(s.fineLines, selected.year),
          expenses: s.expenses,
          paymentLine: paymentSummary(
            s.paymentMethod,
            parsePaymentDetails(s.paymentDetails),
          ),
          // Unmasked: both of these screens live behind the app's own auth, and
          // the payment is made from one of them. Only the emailed PDF masks.
          paymentDetails: paymentDetailLines(
            s.paymentMethod,
            parsePaymentDetails(s.paymentDetails),
          ),
          events: eventViews(s.events, formatDateTimeTz),
          parts: partViews(s.parts, s.netTotal, { formatDate: formatDateTimeTz }),
          partsLive: s.status !== "DECLINED" && s.status !== "EXPIRED",
          hours: hoursViewOf(s),
        }}
        hoursAction={(() => {
          const pending = decidableAdjustment.get(s.id);
          return pending ? (
            <DecideHoursChange
              adjustmentId={pending.id}
              who={nameOf(s)}
              note={pending.note}
              expectedSalary={pending.expectedSalary}
              currentSalary={
                (s.hoursSalary ?? 0) +
                s.hoursAdjustments
                  .filter((a) => a.status === "APPROVED")
                  .reduce((sum, a) => sum + (a.amount ?? 0), 0)
              }
            />
          ) : undefined;
        })()}
      />
    );

    /**
     * The one place a row's verbs are decided: whether the row is still
     * waiting on a decision, AND whether the viewer is the reviewer. Neither
     * alone is enough, and anyone else gets the shell, which has no move to
     * offer and does not even pull the action module into the bundle.
     */
    // WITH_LEAD too: finance may pay past the lead (FINANCE_PAYABLE in
    // ../finance/actions).
    const payable =
      (AWAITING.includes(s.status) || s.status === "WITH_LEAD") && canPay;
    const node = payable ? (
      <FinanceRow
        submissionId={s.id}
        summary={summary}
        // Revising the figures is offered only on a row this reviewer can pay
        // — the same establishment the Confirm button rests on. A ledger-bound
        // line carries its own note so the reviewer edits a line they can
        // recognise rather than an id.
        // Not on a split request one department has already paid: its figures
        // are what that payment was made against (editSubmissionAsFinance).
        edit={
          payable && !partlyPaid
            ? {
                baseSalary: s.baseSalary,
                // A split request is revised a department at a time, and not
                // at all once one department has paid (editSubmissionAsFinance).
                parts: s.parts.map((p) => ({
                  id: p.id,
                  departmentName: p.departmentName,
                  salary: p.salary,
                  carriesLedger: p.carriesLedger,
                })),
                bonusLines: s.bonusLines.map((l) => ({
                  id: l.id,
                  label: l.note ?? "Bonus",
                  amount: l.amount,
                })),
                fineLines: s.fineLines.map((l) => ({
                  id: l.id,
                  label: l.note ?? PENALTY_LABEL[l.type],
                  amount: l.amount,
                })),
                expenses: s.expenses.map((e) => ({
                  id: e.id,
                  label: e.label,
                  amountCents: e.amountCents,
                  hasReceipt: e.receipt !== null,
                })),
              }
            : undefined
        }
      >
        {detail}
      </FinanceRow>
    ) : (
      // No tick of its own, but the space one takes — the spacer draws itself
      // only while the board has something tickable, so a settled month is not
      // indented for a column it does not have.
      <PanelRowShell summary={summary} select={<RowTickSpacer />}>
        {detail}
      </PanelRowShell>
    );

    return {
      id: s.id,
      name: summary.name,
      departments: s.user.memberships.map((m) => m.department.name),
      status: s.status,
      statusLabel: partlyPaid ? "Partly paid" : PAYROLL_STATUS_LABEL[s.status],
      method: s.paymentMethod,
      net: s.netTotal,
      paidNet: paidOut,
      waitingSince: waitingSince?.getTime() ?? null,
      periodKey,
      periodLabel: label,
      payable,
      // What this row is to the money lines. The page reads the status; the
      // board only adds up what it is handed.
      money: AWAITING.includes(s.status)
        ? "awaiting"
        : s.status === "PROCESSED"
          ? "paid"
          : "none",
      countable: COUNTABLE.includes(s.status),
      node,
    };
  });

  const sheetRows = registerRows(month.countable, selected.year);

  /**
   * What the queue's strip needs beyond the rows themselves. `listUnfiled`
   * carries the same rule the page used to apply around the list below —
   * before the window closes, "did not file" only means "has not filed yet".
   */
  const boardSummary: PanelBoardSummary = {
    periodLabel: label,
    notFiledHint: heldOpen
      ? "Filing held open — no cutoff"
      : `Filing ${periodClosed ? "closed" : "closes"} ${formatTashkent(selected.filingClosesAt)}`,
    unfiled: unfiled.map((e) => ({
      id: e.id,
      name: e.name ?? e.email ?? "—",
      departments: e.memberships.map((m) => m.department.name),
    })),
    listUnfiled: periodClosed,
    unfiledNote:
      "Nobody here is chased or penalized — they simply file in the next month\u2019s cycle, and that snapshot sweeps up anything unpaid.",
  };

  // Counted off the rows already loaded rather than re-queried: a month with
  // expired filings is short a few lines on the register, and dropping them
  // silently would look like it had lost something.
  const expiredCount = submissions.filter((s) => s.status === "EXPIRED").length;

  const pillClass = (active: boolean) =>
    `whitespace-nowrap rounded-full border px-3 py-1 text-xs font-semibold transition ${
      active
        ? "border-brand bg-brand-soft text-brand"
        : "border-line text-muted-fg hover:text-ink"
    }`;

  const VIEWS: { key: PanelView; label: string }[] = [
    { key: "queue", label: "Queue" },
    { key: "sheet", label: "Sheet" },
  ];

  return (
    // The register is ten columns wide and the queue is a list, so the page
    // takes the width its content needs. Both classes are written out because
    // Tailwind only ships classes it can see in the source.
    <main
      className={`mx-auto w-full flex-1 px-4 py-8 ${
        view === "sheet" ? "max-w-7xl" : "max-w-4xl"
      }`}
    >
      <header className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="mt-1 text-2xl font-bold text-ink">Payroll panel</h1>
          <p className="mt-1 text-sm text-muted-fg">
            {view === "sheet"
              ? `${label} as a register — one line per request, in the same columns as the finance team's monthly tab. `
              : `Every ${label} request, most urgent first. `}
            {view === "sheet"
              ? canRecord
                ? "UZS, SGD and the Wise fee are yours to fill in as each payment settles."
                : "The settled amounts are recorded by finance."
              : canPay
                ? "Confirming a payment records the fine deduction and closes the request; declining sends it back with a note. Tick several rows to pay them in one go."
                : "Read-only — requests are decided and paid by finance."}
          </p>
        </div>
        <BackLink href="/payroll" label="Payroll" />
      </header>

      {/* Reachable while payroll is shut, and only by an admin — so say which
          of the two it is, or a panel with every verb missing reads as broken
          rather than as closed. */}
      {!payrollOpen && (
        <div className="mb-5 rounded-xl border border-line bg-surface p-4">
          <p className="text-sm font-semibold text-ink">
            Payroll is closed — this is the record
          </p>
          <p className="mt-1 text-sm text-muted-fg">
            Everyone else sees the coming-soon screen, and nothing here can be
            paid, declined or recorded until payroll reopens. What was already
            filed is still listed in full, invoices and receipts included, and
            no request expires or is chased while the feature is shut.
          </p>
        </div>
      )}

      {carryOver.length > 0 && (
        <p className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-xs text-muted-fg">
          <span>Also awaiting payment in</span>
          {carryOver.map((x) => (
            <Link
              key={x.id}
              href={hrefFor(x.key, view)}
              className="font-semibold text-brand hover:underline"
            >
              {`${x.label} · ${formatMoney(x.total)}`}
            </Link>
          ))}
          <span>— approvals may cross a filing cutoff.</span>
        </p>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        {/* Same month, read two ways. Both links carry the selected period, so
            switching view never silently moves the reader to another month. */}
        <div
          className="inline-flex shrink-0 gap-1 rounded-full border border-line bg-surface p-1"
          role="group"
          aria-label="Panel view"
        >
          {VIEWS.map((v) => (
            <Link
              key={v.key}
              href={hrefFor(periodKey, v.key)}
              aria-current={view === v.key ? "page" : undefined}
              className={`whitespace-nowrap rounded-full px-3 py-1 text-xs font-semibold transition ${
                view === v.key
                  ? "bg-brand-soft text-brand"
                  : "text-muted-fg hover:text-ink"
              }`}
            >
              {v.label}
            </Link>
          ))}
        </div>

        {periods.length > 1 && (
          <div className="flex flex-wrap gap-2">
            {periods.map((x) => (
              <Link
                key={x.id}
                href={hrefFor(periodKeyOf(x), view)}
                className={pillClass(x.id === selected.id)}
              >
                {payrollPeriodLabel(x.year, x.month)}
              </Link>
            ))}
          </div>
        )}
      </div>

      {view === "sheet" ? (
        <>
          <PanelSummary stats={stats} />

          {sheetRows.length === 0 ? (
            <div className="rounded-xl border border-line bg-surface px-4 py-8 text-center">
              <p className="text-sm font-semibold text-ink">
                Nothing to register
              </p>
              <p className="mt-1 text-xs text-muted-fg">
                {label} requests appear here the moment someone files.
              </p>
            </div>
          ) : (
            <SheetTable
              rows={sheetRows}
              editable={canRecord}
              periodKey={periodKey}
            />
          )}

          {expiredCount > 0 && (
            <p className="mt-3 px-1 text-xs text-muted-fg">
              {`${expiredCount} expired ${expiredCount === 1 ? "filing is" : "filings are"} not listed — an expired request is never paid, it rolls into the next month's cycle.`}
            </p>
          )}
        </>
      ) : (
        <>
          {items.length === 0 ? (
            <div className="rounded-xl border border-line bg-surface px-4 py-8 text-center">
              <p className="text-sm font-semibold text-ink">Nothing filed yet</p>
              <p className="mt-1 text-xs text-muted-fg">
                {label} requests land here the moment someone files.
              </p>
            </div>
          ) : (
            <PanelBoard
              items={items}
              searchPlaceholder="Search name, department, source or status…"
              sourceNote="Pay out per source, then reconcile against the sheet."
              emptyHint={`No ${label} requests match these filters.`}
              // The batch bar is a verb, so it comes from here and only for
              // the reviewer — the board itself never grows one.
              batchBar={canPay ? <BatchPayBar /> : undefined}
              summary={boardSummary}
            />
          )}
        </>
      )}
    </main>
  );
}
