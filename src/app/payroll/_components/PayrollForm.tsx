"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { submitPayroll } from "../actions";
import { freshlogHoursReady } from "../hoursActions";
import { formatMoney } from "@/lib/penalties";
import {
  computeNet,
  formatCents,
  MAX_PAYROLL_EXPENSES,
  parseAmountCents,
  roundingCents,
  MAX_RECEIPT_BYTES,
  methodIsCash,
  partAmount,
  paymentFieldsFor,
  validatePaymentDetails,
  PAYROLL_METHOD_LABEL,
  PAYROLL_METHODS_OFFERED,
  RECEIPT_MIME_TYPES,
  type PaymentDetails,
  type PaymentFieldKey,
  type PayrollMethod,
} from "@/lib/payrollTypes";
import { formatMinutes } from "@/lib/hoursPay";
import { makesPart, submitNote, type Approver } from "@/lib/payrollDesk";
import { PlusIcon, TrashIcon } from "@/app/dashboard/_components/icons";
import { LedgerBreakdown, type LedgerLineView } from "./LedgerBreakdown";
import { HoursBreakdown, type HoursView } from "./HoursBreakdown";
import { ResubmitCountdown } from "./ResubmitCountdown";

type ExpenseDraft = {
  key: number;
  /** Set when the line came back from a declined submission — resubmitting
   * keeps that row (and its stored receipt) instead of recreating it. */
  existingId: string | null;
  existingReceiptName: string | null;
  label: string;
  amount: string;
  file: File | null;
};

/** Where a mentor corrects a session. */
const FRESHLOG_SESSIONS_URL = "https://www.freshlog.net/sessions";

type HoursTotal = { minutes: number; salary: number };

function hoursTotal(hours: HoursView): HoursTotal {
  return { minutes: hours.lines.reduce((s, l) => s + l.minutes, 0), salary: hours.salary };
}

/**
 * Cents → what the field shows: "1.95", or "39" when there are no cents. The
 * amount is never rounded on the way in or out — only the net is.
 */
function centsToInput(cents: number): string {
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

export type PrefillExpense = {
  id: string;
  label: string;
  amountCents: number;
  receiptName: string | null;
};

/**
 * The monthly filing form: self-reported base salary, the read-only ledger
 * snapshot preview, repeatable expense lines with optional receipts, the
 * payment method, and the running arithmetic — base + bonuses − fines +
 * expenses — shown as sums, not just a result. One submit files the request
 * and generates the invoice PDF; the same form reopens to refile after a
 * decline, or to edit a request finance hasn't reached yet (see `mode`).
 *
 * Someone in two or more departments (`departments`) gets a salary box per
 * department instead of one, and picks which department their bonuses, fines
 * and expenses go with: the request is split into parts that each department's
 * lead approves and pays on their own (PayrollPart).
 */
export function PayrollForm({
  periodLabel,
  closesLabel,
  snapshot,
  prefill,
  mode,
  departments,
  hours,
  approver,
}: {
  periodLabel: string;
  /** When filing shuts, or null while the period is held open with no cutoff. */
  closesLabel: string | null;
  snapshot: {
    bonuses: LedgerLineView[];
    fines: LedgerLineView[];
    bonusesTotal: number;
    finesTotal: number;
  };
  prefill: {
    baseSalary: number | null;
    method: PayrollMethod;
    details: PaymentDetails;
    /** The declined submission's expense lines, back on the reopened form. */
    expenses?: PrefillExpense[];
    /** A filed request's department split, as starting values. */
    parts?: {
      salaries: Record<string, number>;
      ledgerDepartmentId: string | null;
      /** The department the last filing's Freshlog hours were paid through. */
      hoursDepartmentId?: string | null;
    };
  };
  /**
   * Which of the three ways this form is open:
   *  - file   — nothing filed for this period yet
   *  - refile — finance declined it; there's a clock and a reason
   *  - edit   — it's filed and nobody has reviewed it, so it can still change
   */
  mode:
    | { kind: "file" }
    | {
        kind: "refile";
        /** Null while the period is held open: no cutoff, so no clock. */
        deadlineIso: string | null;
        deadlineLabel: string | null;
        note: string | null;
      }
    | { kind: "edit" };
  /**
   * The departments that pay this person, when there are two or more — the
   * form then splits the salary between them. Absent for everyone else.
   */
  departments?: { id: string; name: string; approver: Approver }[];
  /**
   * Paid by the hour: the Freshlog hours this filing would bill, worked out on
   * the server against what earlier requests already billed. The base salary
   * (or one department's, when split) is then this figure and not typed — the
   * server bills it again at submit and ignores anything sent for it.
   */
  hours?: HoursView;
  /**
   * Who approves this request before finance pays it, if anyone does.
   * On a split request each of the `departments` says so for itself.
   */
  approver: Approver;
}) {
  const split = departments !== undefined && departments.length >= 2;
  const [hoursDept, setHoursDept] = useState(() => {
    const last = prefill.parts?.hoursDepartmentId;
    return departments?.some((d) => d.id === last)
      ? last!
      : (departments?.[0]?.id ?? "");
  });
  const [base, setBase] = useState(
    prefill.baseSalary != null ? String(prefill.baseSalary) : "",
  );
  // One salary per department, as typed. Starts from the last filing's split
  // where that department was part of it, and blank otherwise — a department
  // added since then gets no guessed figure.
  const [salaries, setSalaries] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      (departments ?? []).map((d) => {
        const last = prefill.parts?.salaries[d.id];
        return [d.id, last != null ? String(last) : ""];
      }),
    ),
  );
  const [ledgerDept, setLedgerDept] = useState(() => {
    const last = prefill.parts?.ledgerDepartmentId;
    return departments?.some((d) => d.id === last)
      ? last!
      : (departments?.[0]?.id ?? "");
  });
  const [expenses, setExpenses] = useState<ExpenseDraft[]>(() =>
    (prefill.expenses ?? []).map((e, i) => ({
      key: i + 1,
      existingId: e.id,
      existingReceiptName: e.receiptName,
      label: e.label,
      amount: centsToInput(e.amountCents),
      file: null,
    })),
  );
  const nextKey = useRef((prefill.expenses?.length ?? 0) + 1);
  const [method, setMethod] = useState<PayrollMethod>(prefill.method);
  // One bag for every payout field. Switching method changes which of them are
  // asked for (paymentFieldsFor) but keeps what was already typed, so flicking
  // between the two card methods doesn't wipe the card you just entered — only
  // the fields the chosen method asks for are submitted.
  const [details, setDetails] = useState<PaymentDetails>(prefill.details);
  const detailFields = paymentFieldsFor(method);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  // Reading the hours again without a reload: only the server's figures
  // change, and everything typed below is state here, so it stays. Freshlog is
  // asked first, because without its answer the page would come back with no
  // hours form and take the open one away.
  const router = useRouter();
  const [isRefreshing, startRefreshing] = useTransition();
  const [hoursError, setHoursError] = useState(false);
  // The hours before the last refresh that worked, to say what it changed.
  const [hoursBefore, setHoursBefore] = useState<HoursTotal | null>(null);
  const hoursNow = hours ? hoursTotal(hours) : null;
  const refreshHours = useCallback(() => {
    startRefreshing(async () => {
      const ready = await freshlogHoursReady().catch(() => false);
      startRefreshing(() => {
        setHoursError(!ready);
        setHoursBefore(ready && hours ? hoursTotal(hours) : null);
        if (ready) router.refresh();
      });
    });
  }, [router, hours]);
  // Someone who went to Freshlog from here probably fixed a session, so the
  // hours are read again when they look at this tab next. Coming back can fire
  // both events; the flag makes it one refresh.
  const wentToFreshlog = useRef(false);
  useEffect(() => {
    function onReturn() {
      if (!wentToFreshlog.current || document.visibilityState !== "visible") return;
      wentToFreshlog.current = false;
      refreshHours();
    }
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [refreshHours]);
  const markFreshlogVisit = () => {
    wentToFreshlog.current = true;
  };

  const wholeDollars = (text: string) =>
    /^\d+$/.test(text.trim()) ? Number(text.trim()) : null;
  // Each department's salary, or null where the box isn't a whole number yet.
  const salaryValues = (departments ?? []).map((d) => ({
    ...d,
    salary:
      hours && d.id === hoursDept ? hours.salary : wholeDollars(salaries[d.id] ?? ""),
  }));
  const baseValue = split
    ? salaryValues.some((d) => d.salary == null)
      ? null
      : salaryValues.reduce((sum, d) => sum + d.salary!, 0)
    : hours
      ? hours.salary
      : wholeDollars(base);
  // For the totals an empty box counts as nothing yet. Holding the whole sum
  // back until every box is filled told an hourly mentor with two departments
  // that they would receive $0. Submit still asks for each box.
  const baseSoFar = split
    ? salaryValues.reduce((sum, d) => sum + (d.salary ?? 0), 0)
    : (baseValue ?? 0);
  const expensesTotalCents = expenses.reduce(
    (s, e) => s + (parseAmountCents(e.amount) ?? 0),
    0,
  );
  const totals = {
    baseSalary: baseSoFar,
    bonusesTotal: snapshot.bonusesTotal,
    finesTotal: snapshot.finesTotal,
    expensesTotalCents,
  };
  // What lands in the account: the exact sum, rounded to the whole dollar once.
  const net = computeNet(totals);
  const rounding = roundingCents(totals);
  // What each department will pay, exactly as the server will split it.
  const partMoney = salaryValues.map((d) => ({
    salary: d.salary ?? 0,
    carriesLedger: d.id === ledgerDept,
  }));
  const partPreview = split
    ? salaryValues.map((d, i) => ({
        id: d.id,
        name: d.name,
        amount: partAmount(partMoney[i], partMoney, net),
        carriesLedger: d.id === ledgerDept,
      }))
    : [];

  function patchExpense(key: number, patch: Partial<ExpenseDraft>) {
    setExpenses((prev) =>
      prev.map((e) => (e.key === key ? { ...e, ...patch } : e)),
    );
  }

  function patchDetail(key: PaymentFieldKey, value: string) {
    setDetails((prev) => ({ ...prev, [key]: value }));
  }

  function pickReceipt(key: number, file: File | null) {
    if (file) {
      if (file.size > MAX_RECEIPT_BYTES) {
        setError("That receipt is over 4MB — attach a smaller file.");
        return;
      }
      if (!RECEIPT_MIME_TYPES.includes(file.type)) {
        setError("Receipts must be an image or a PDF.");
        return;
      }
    }
    setError(null);
    patchExpense(key, { file });
  }

  function submit() {
    if (split) {
      const missing = salaryValues.find((d) => d.salary == null);
      if (missing) {
        setError(
          `Enter your salary from ${missing.name} in whole dollars — 0 if they pay you nothing this month.`,
        );
        return;
      }
    }
    if (baseValue == null) {
      setError("Enter your base salary in whole dollars.");
      return;
    }
    for (const e of expenses) {
      if (!e.label.trim()) {
        setError("Every expense needs a label.");
        return;
      }
      if (parseAmountCents(e.amount) == null) {
        setError(`Expense “${e.label.trim()}” needs an amount in dollars.`);
        return;
      }
    }
    const detailsError = validatePaymentDetails(method, details);
    if (detailsError) {
      setError(detailsError);
      return;
    }
    if (net < 0) {
      setError("The total can't go below zero — your fines exceed the rest.");
      return;
    }
    const carrying = partPreview.find((p) => p.carriesLedger);
    if (carrying && carrying.amount < 0) {
      setError(
        `Your fines are more than your ${carrying.name} part — put bonuses, fines and expenses on a department with a bigger share.`,
      );
      return;
    }

    setError(null);
    const fd = new FormData();
    fd.set("baseSalary", String(baseValue));
    if (split) {
      fd.set(
        "parts",
        JSON.stringify(
          salaryValues.map((d) => ({
            departmentId: d.id,
            // The hours department's salary is billed on the server.
            salary: hours && d.id === hoursDept ? "0" : String(d.salary),
          })),
        ),
      );
      fd.set("ledgerDepartmentId", ledgerDept);
      if (hours) fd.set("hoursDepartmentId", hoursDept);
    }
    fd.set("paymentMethod", method);
    for (const f of detailFields) {
      fd.set(`detail_${f.key}`, (details[f.key] ?? "").trim());
    }
    fd.set(
      "expenses",
      JSON.stringify(
        expenses.map((e) => ({
          ...(e.existingId ? { id: e.existingId } : {}),
          label: e.label.trim(),
          amount: e.amount.trim(),
        })),
      ),
    );
    expenses.forEach((e, i) => {
      if (e.file) fd.set(`receipt_${i}`, e.file);
    });

    startTransition(async () => {
      try {
        const res = await submitPayroll(fd);
        if (!res.ok) setError(res.error);
        // On success the revalidated page swaps this form for the status view.
      } catch {
        setError("Couldn't submit — please try again.");
      }
    });
  }

  // Who gets it first. On a split request that follows what is typed, since a
  // department paying nothing has no part for its lead to approve.
  const sendsTo = submitNote({
    edit: mode.kind === "edit",
    ...(split
      ? {
          parts: salaryValues.filter((d) =>
            makesPart({
              salary: d.salary,
              carriesLedger: d.id === ledgerDept,
              carriesHours: hours !== undefined && d.id === hoursDept,
            }),
          ),
        }
      : { approver }),
  });

  const mathRows: { label: string; value: string; tone?: string }[] = [
    { label: "Base salary", value: formatMoney(baseSoFar) },
    {
      label: "Bonuses",
      value: `+ ${formatMoney(snapshot.bonusesTotal)}`,
      tone: "text-green-700",
    },
    {
      label: "Fines",
      value: `− ${formatMoney(snapshot.finesTotal)}`,
      tone: "text-red-600",
    },
    { label: "Expenses", value: `+ ${formatCents(expensesTotalCents)}` },
    // Only when there is one. Without this line the column visibly misses by a
    // few cents, which reads as a bug rather than as the rounding it is.
    ...(rounding !== 0
      ? [
          {
            label: "Rounding",
            value: `${rounding > 0 ? "+" : "−"} ${formatCents(Math.abs(rounding))}`,
          },
        ]
      : []),
  ];

  // Where the hours come from and how to correct them: under the one salary, or
  // under the departments of a split request.
  // Without a lead of their own, finance decides a change (adjustmentDeciders).
  const hoursApprover = split
    ? departments.find((d) => d.id === hoursDept)?.approver
    : approver;
  const hoursHint = (
    <>
      <p className={`${split ? "mt-2" : "mt-1"} text-xs text-muted-fg`}>
        {/* Split, the field itself says "from hours". */}
        {!split && "From your Freshlog hours. "}If a session is wrong, fix it in{" "}
        {/* Middle-click and "open in new tab" count as going there too. */}
        <a
          href={FRESHLOG_SESSIONS_URL}
          target="_blank"
          rel="noreferrer"
          onClick={markFreshlogVisit}
          onAuxClick={markFreshlogVisit}
          className="whitespace-nowrap font-medium text-brand hover:underline"
        >
          Freshlog ↗
        </a>{" "}
        and come back: the hours here update. If something else is wrong,{" "}
        {mode.kind === "file" ? "submit" : "resend"} first, then ask{" "}
        {hoursApprover === "lead" ? "your lead" : "finance"} to change it.
      </p>
      {/* A line of its own: next to the link above, a thumb hits the wrong one. */}
      <div className="flex flex-wrap items-center gap-x-3 text-xs">
        <button
          type="button"
          disabled={isRefreshing}
          onClick={refreshHours}
          className="py-2 font-medium text-brand hover:underline disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isRefreshing ? "Refreshing…" : "Refresh hours"}
        </button>
        {hoursBefore && hoursNow && !isRefreshing && (
          <p role="status" className="font-medium text-green-700">
            {hoursBefore.minutes === hoursNow.minutes && hoursBefore.salary === hoursNow.salary
              ? "Checked just now, the total is the same."
              : `Hours updated: ${formatMinutes(hoursBefore.minutes)} → ${formatMinutes(hoursNow.minutes)}, ${formatMoney(hoursBefore.salary)} → ${formatMoney(hoursNow.salary)}.`}
          </p>
        )}
      </div>
      {hoursError && !isRefreshing && (
        <p role="status" className="text-xs text-red-600">
          Couldn&rsquo;t get your hours from Freshlog just now, so these are the
          ones from before. Try again in a minute.
        </p>
      )}
      {mode.kind !== "file" && (
        <p className="mt-1 text-xs text-amber-700">
          Resending bills your hours again from Freshlog and clears any change
          already approved.
        </p>
      )}
    </>
  );

  return (
    <section className="panel">
      {mode.kind === "refile" && (
        <div className="mb-4 rounded-xl bg-red-50/60 p-3">
          <p className="text-sm font-semibold text-red-700">
            Declined — fix it and resend
          </p>
          {mode.note && (
            <p className="mt-1 text-xs text-ink">“{mode.note}”</p>
          )}
          <div className="mt-1.5">
            {mode.deadlineIso && mode.deadlineLabel ? (
              <ResubmitCountdown
                deadlineIso={mode.deadlineIso}
                deadlineLabel={mode.deadlineLabel}
              />
            ) : (
              // Nothing to count down to — the month has no cutoff yet, and a
              // ticking clock would invent one.
              <p className="text-xs text-red-700">
                {`No deadline — ${periodLabel} is being held open, so resend it whenever you're ready.`}
              </p>
            )}
          </div>
        </div>
      )}

      {/* No countdown here on purpose: an edit is bounded by the review, not
          by a clock. It stops being possible the moment an admin acts. */}
      {mode.kind === "edit" && (
        <div className="mb-4 rounded-xl bg-brand-soft p-3">
          <p className="text-sm font-semibold text-brand">
            In review — you can still change it
          </p>
          <p className="mt-1 text-xs text-ink">
            Resending replaces the request you filed. Once it is paid or
            declined, this closes.
          </p>
        </div>
      )}

      <div className="flex items-baseline justify-between gap-3">
        <h2 className="sec-title">
          {mode.kind === "file"
            ? `File for ${periodLabel}`
            : mode.kind === "refile"
              ? `Refile for ${periodLabel}`
              : `Edit your ${periodLabel} request`}
        </h2>
        {mode.kind === "file" && (
          <span className="text-right text-xs text-muted-fg">
            {closesLabel ? `Filing closes ${closesLabel}` : "Filing held open"}
          </span>
        )}
      </div>

      {/* Base salary — one box, or one per department */}
      {split ? (
        <div className="mt-4">
          <p className="text-xs font-semibold text-muted-fg">
            Base salary by department (USD)
          </p>
          <p className="mt-1 text-xs text-muted-fg">
            You work in more than one department, so each pays its own part —
            and each department&rsquo;s lead approves and pays only theirs.
            Put 0 for a department that pays you nothing this month.
          </p>
          <ul className="mt-2 flex flex-col gap-2">
            {salaryValues.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-2">
                <label
                  htmlFor={`payroll-base-${d.id}`}
                  className="w-44 min-w-0 truncate text-sm text-ink"
                >
                  {d.name}
                </label>
                {/* Kept together, or the $ stays behind when a phone wraps. */}
                <span className="flex items-center gap-2">
                <span className="text-sm font-semibold text-muted-fg">$</span>
                {hours && d.id === hoursDept ? (
                  <span className="min-w-32 whitespace-nowrap rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-semibold tabular-nums text-ink">
                    {hours.salary.toLocaleString("en-US")}
                    <span className="ml-1 text-xs font-normal text-muted-fg">from hours</span>
                  </span>
                ) : (
                <input
                  id={`payroll-base-${d.id}`}
                  type="text"
                  inputMode="numeric"
                  value={salaries[d.id] ?? ""}
                  onChange={(e) =>
                    setSalaries((prev) => ({ ...prev, [d.id]: e.target.value }))
                  }
                  placeholder="0"
                  className="w-32 rounded-lg border border-line px-3 py-2 text-sm tabular-nums text-ink placeholder:text-muted-fg focus:border-brand focus:outline-none"
                />
                )}
                </span>
              </li>
            ))}
          </ul>
          {hours && (
            <label className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-fg">
              <span>Your Freshlog hours are paid by</span>
              <select
                value={hoursDept}
                onChange={(e) => setHoursDept(e.target.value)}
                className="rounded-lg border border-line px-2.5 py-1.5 text-sm text-ink focus:border-brand focus:outline-none"
              >
                {salaryValues.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {hours && hoursHint}
          <label className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-fg">
            <span>Bonuses, fines and expenses go with</span>
            <select
              value={ledgerDept}
              onChange={(e) => setLedgerDept(e.target.value)}
              className="rounded-lg border border-line px-2.5 py-1.5 text-sm text-ink focus:border-brand focus:outline-none"
            >
              {salaryValues.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : hours ? (
        <div className="mt-4">
          <p className="text-xs font-semibold text-muted-fg">
            Base salary (USD)
          </p>
          <p className="mt-1.5 text-2xl font-bold tabular-nums text-ink">
            {formatMoney(hours.salary)}
          </p>
          {hoursHint}
        </div>
      ) : (
        <div className="mt-4">
          <label
            htmlFor="payroll-base"
            className="text-xs font-semibold text-muted-fg"
          >
            Base salary (USD)
          </label>
          <div className="mt-1.5 flex items-center gap-2">
            <span className="text-sm font-semibold text-muted-fg">$</span>
            <input
              id="payroll-base"
              type="text"
              inputMode="numeric"
              value={base}
              onChange={(e) => setBase(e.target.value)}
              placeholder="500"
              className="w-32 rounded-lg border border-line px-3 py-2 text-sm tabular-nums text-ink placeholder:text-muted-fg focus:border-brand focus:outline-none"
            />
          </div>
          {/* This used to be a "+" for a second salary from another
              department, summed into this one figure. That sent the other
              department's money to this department's lead to approve and pay,
              and its own lead never saw it. A seat in that department is what
              splits the request properly instead. */}
          <p className="mt-1.5 text-xs text-muted-fg">
            Paid by another department too? Ask an admin to add you to it on the
            Departments page. Your salary is then split here, and each
            department&rsquo;s lead approves and pays their own part.
          </p>
        </div>
      )}

      {hours && (
        <div className="mt-4">
          <HoursBreakdown hours={hours} />
          <p className="mt-2 text-xs text-muted-fg">
            Sessions you log after you submit go into your next request.
          </p>
        </div>
      )}

      {/* Ledger snapshot preview */}
      <div className="mt-5">
        <p className="mb-2 text-xs font-semibold text-muted-fg">
          Bonuses and fines, as they stand when you submit
        </p>
        <LedgerBreakdown {...snapshot} />
      </div>

      {/* Expenses */}
      <div className="mt-5">
        <p className="text-xs font-semibold text-muted-fg">
          Miscellaneous expenses
        </p>
        {expenses.length > 0 && (
          <ul className="mt-2 flex flex-col gap-2">
            {expenses.map((e, i) => (
              <li key={e.key} className="rise-in flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={e.label}
                  onChange={(ev) => patchExpense(e.key, { label: ev.target.value })}
                  placeholder={`Expense ${i + 1} — e.g. taxi to a partner meeting`}
                  aria-label={`Expense ${i + 1} description`}
                  maxLength={120}
                  className="min-w-40 flex-1 rounded-lg border border-line px-3 py-2 text-sm text-ink placeholder:text-muted-fg focus:border-brand focus:outline-none"
                />
                <div className="flex items-center gap-1 rounded-lg border border-line px-3 py-2">
                  <span className="text-sm text-muted-fg">$</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={e.amount}
                    onChange={(ev) => patchExpense(e.key, { amount: ev.target.value })}
                    placeholder="0"
                    aria-label={`Expense ${i + 1} amount in dollars`}
                    className="w-14 bg-transparent text-sm tabular-nums text-ink placeholder:text-muted-fg focus:outline-none"
                  />
                </div>
                <label className="cursor-pointer rounded-full border border-line px-3 py-2 text-xs font-medium text-brand transition hover:bg-canvas">
                  {e.file ? (
                    <span className="max-w-32 truncate align-middle">
                      {e.file.name}
                    </span>
                  ) : e.existingReceiptName ? (
                    <span className="max-w-32 truncate align-middle">
                      {e.existingReceiptName}
                    </span>
                  ) : (
                    "Receipt (optional)"
                  )}
                  <input
                    type="file"
                    accept={RECEIPT_MIME_TYPES.join(",")}
                    className="sr-only"
                    onChange={(ev) => pickReceipt(e.key, ev.target.files?.[0] ?? null)}
                  />
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setExpenses((prev) => prev.filter((x) => x.key !== e.key))
                  }
                  aria-label={`Remove expense ${i + 1}`}
                  className="rounded-lg p-2 text-red-600 transition hover:bg-canvas"
                >
                  <TrashIcon className="h-4 w-4" />
                </button>
              </li>
            ))}
          </ul>
        )}
        {expenses.length < MAX_PAYROLL_EXPENSES ? (
          <button
            type="button"
            onClick={() =>
              setExpenses((prev) => [
                ...prev,
                {
                  key: nextKey.current++,
                  existingId: null,
                  existingReceiptName: null,
                  label: "",
                  amount: "",
                  file: null,
                },
              ])
            }
            className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-xs font-semibold text-brand transition hover:border-brand/40 hover:bg-canvas"
          >
            <PlusIcon className="h-3.5 w-3.5" />
            Add an expense
          </button>
        ) : (
          // At the cap the button used to just vanish, which reads as the form
          // breaking rather than as a limit — say so instead.
          <p className="mt-2 text-xs text-muted-fg">
            {`That's the maximum of ${MAX_PAYROLL_EXPENSES} expense lines — combine a few, or put the rest on next month's request.`}
          </p>
        )}
      </div>

      {/* Preferred payment method */}
      <div className="mt-5">
        <label
          htmlFor="payroll-method"
          className="text-xs font-semibold text-muted-fg"
        >
          Preferred payment method
        </label>
        {/* A dropdown rather than the pills this used to be: the list mirrors
            the accounting sheet's "Source" column, and it changes with that
            sheet — options come straight from PAYROLL_METHODS_OFFERED, so
            finance adding or dropping a source never touches this file.
            A request filed under a source that has since been retired keeps it
            listed, exactly once, so reopening that form shows what was chosen
            instead of silently moving the money somewhere else. Picking
            anything current drops it from the list, because it can't be
            chosen again. */}
        <div className="mt-1.5">
          <select
            id="payroll-method"
            value={method}
            onChange={(e) => setMethod(e.target.value as PayrollMethod)}
            className="w-72 max-w-full rounded-lg border border-line px-3 py-2 text-sm text-ink focus:border-brand focus:outline-none"
          >
            {(PAYROLL_METHODS_OFFERED.includes(method)
              ? PAYROLL_METHODS_OFFERED
              : [method, ...PAYROLL_METHODS_OFFERED]
            ).map((m) => (
              <option key={m} value={m}>
                {PAYROLL_METHOD_LABEL[m]}
              </option>
            ))}
          </select>
        </div>
        {/* Whatever this method asks for. The list is data (paymentFieldsFor),
            so a new method's fields appear here — and are validated and stored
            — without touching this file. */}
        {detailFields.length > 0 && (
          <div className="rise-in mt-2 flex flex-wrap gap-2">
            {detailFields.map((f) => (
              <label key={f.key} className="flex flex-col gap-1">
                <span className="text-xs font-medium text-muted-fg">
                  {f.label}
                </span>
                {f.kind === "note" ? (
                  <textarea
                    value={details[f.key] ?? ""}
                    onChange={(e) => patchDetail(f.key, e.target.value)}
                    placeholder={f.placeholder}
                    maxLength={f.maxLength}
                    rows={3}
                    className="w-72 max-w-full rounded-lg border border-line px-3 py-2 text-sm text-ink placeholder:text-muted-fg focus:border-brand focus:outline-none"
                  />
                ) : (
                  <input
                    type={
                      f.kind === "email"
                        ? "email"
                        : f.kind === "phone"
                          ? "tel"
                          : "text"
                    }
                    inputMode={f.kind === "card" ? "numeric" : undefined}
                    autoComplete="off"
                    value={details[f.key] ?? ""}
                    onChange={(e) => patchDetail(f.key, e.target.value)}
                    placeholder={f.placeholder}
                    maxLength={f.maxLength}
                    className="w-72 max-w-full rounded-lg border border-line px-3 py-2 text-sm text-ink placeholder:text-muted-fg focus:border-brand focus:outline-none"
                  />
                )}
              </label>
            ))}
          </div>
        )}
        {/* Card numbers are typed here, so say where they go. The invoice is
            emailed, so it carries the last four only — the full number stays
            in the app, where finance reads it to make the payment. */}
        {detailFields.some((f) => f.kind === "card") && (
          <p className="rise-in mt-2 text-xs text-muted-fg">
            Finance sees these to pay you. The emailed invoice shows only the
            last four digits.
          </p>
        )}
        {methodIsCash(method) && (
          <p className="rise-in mt-2 text-xs text-muted-fg">
            Nothing else needed — you&rsquo;ll be paid in cash.
          </p>
        )}
        {/* The Uzbek company, and the retired off-app sources. */}
        {detailFields.length === 0 && !methodIsCash(method) && (
          <p className="rise-in mt-2 text-xs text-muted-fg">
            Finance will arrange the details with you directly — nothing to
            enter here.
          </p>
        )}
      </div>

      {/* The arithmetic, then the one button */}
      <div className="mt-5 border-t border-line pt-3">
        <dl className="flex flex-col gap-1">
          {mathRows.map((r) => (
            <div key={r.label} className="flex items-center justify-between text-sm">
              <dt className="text-muted-fg">{r.label}</dt>
              <dd className={`font-medium tabular-nums ${r.tone ?? "text-ink"}`}>
                {r.value}
              </dd>
            </div>
          ))}
          <div className="mt-1 flex items-center justify-between border-t border-line pt-2">
            <dt className="text-sm font-semibold text-ink">You&rsquo;ll receive</dt>
            <dd
              className={`text-base font-bold tabular-nums ${net < 0 ? "text-red-600" : "text-ink"}`}
            >
              {formatMoney(net)}
            </dd>
          </div>
          {/* Who sends which part of it. The parts add up to the total. */}
          {partPreview.map((p) => (
            <div key={p.id} className="flex items-center justify-between text-xs">
              <dt className="text-muted-fg">
                {`from ${p.name}`}
                {p.carriesLedger && partPreview.length > 1 && " (with bonuses, fines and expenses)"}
              </dt>
              <dd
                className={`font-medium tabular-nums ${p.amount < 0 ? "text-red-600" : "text-ink"}`}
              >
                {formatMoney(p.amount)}
              </dd>
            </div>
          ))}
        </dl>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={isPending}
          onClick={submit}
          className="rounded-full bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isPending
            ? "Submitting…"
            : mode.kind === "file"
              ? "Submit pay request"
              : mode.kind === "refile"
                ? "Resubmit pay request"
                : "Save and resend"}
        </button>
        <p className="text-xs text-muted-fg">
          {sendsTo}
        </p>
      </div>
      {error && <p className="mt-2 text-xs text-red-600">{error}</p>}
    </section>
  );
}
