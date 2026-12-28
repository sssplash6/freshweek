"use client";

// The two halves of changing an hours-based salary: the filer asking, and the
// lead (or finance) deciding. Rules and authorization live server-side in
// ../hoursActions.ts; these only collect the words and the amount.

import { useState, useTransition } from "react";
import { parseAdjustmentAmount } from "@/lib/hoursPay";
import { decideHoursAdjustment, requestHoursAdjustment } from "../hoursActions";

const field =
  "rounded-lg border border-line px-3 py-2 text-sm text-ink placeholder:text-muted-fg focus:border-brand focus:outline-none";

export function AskHoursChange({
  submissionId,
  askFinance,
}: {
  submissionId: string;
  /** No lead but the filer: finance decides it (adjustmentDeciders). */
  askFinance: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [expected, setExpected] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="rounded-full border border-line px-3 py-1.5 text-xs font-semibold text-brand transition hover:bg-canvas"
      >
        Something wrong? Ask {askFinance ? "finance" : "your lead"} to change it
      </button>
    );
  }
  return (
    <div className="flex flex-col gap-2 border-t border-line pt-3">
      <label htmlFor="hours-ask-note" className="text-xs font-semibold text-ink">
        What&rsquo;s wrong with your hours?
      </label>
      <textarea
        id="hours-ask-note"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        rows={3}
        maxLength={1000}
        placeholder="A session on the 5th isn't in Freshlog, and I can't log it any more."
        className={field}
      />
      <p className="text-xs text-muted-fg">
        A session missing or wrong in Freshlog? Fix it there, then edit and
        resend this request: it&rsquo;s picked up straight away. Ask here only
        for what Freshlog can&rsquo;t show. A session paid from here and also
        logged in Freshlog later would be paid twice, so{" "}
        {askFinance ? "finance" : "your lead"} will check.
      </p>
      <label className="flex flex-wrap items-center gap-2 text-xs text-muted-fg">
        <span>The hours salary you expected (optional)</span>
        <span className="font-semibold">$</span>
        <input
          type="text"
          inputMode="numeric"
          value={expected}
          onChange={(e) => setExpected(e.target.value)}
          className={`${field} w-28 tabular-nums`}
        />
      </label>
      {error && <p className="text-xs font-semibold text-red-600">{error}</p>}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={isPending}
          onClick={() =>
            startTransition(async () => {
              const res = await requestHoursAdjustment(submissionId, { note, expectedSalary: expected });
              if (!res.ok) setError(res.error);
              else setOpen(false);
            })
          }
          className="rounded-full bg-brand px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-brand-dark disabled:opacity-60"
        >
          {isPending ? "Sending…" : "Send to your lead"}
        </button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="rounded-full border border-line px-3 py-1.5 text-xs font-semibold text-muted-fg transition hover:bg-canvas"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

export function DecideHoursChange({
  adjustmentId,
  who,
  note,
  expectedSalary,
  currentSalary,
}: {
  adjustmentId: string;
  who: string;
  note: string;
  expectedSalary: number | null;
  currentSalary: number;
}) {
  const [amount, setAmount] = useState(
    expectedSalary !== null && expectedSalary !== currentSalary
      ? `${expectedSalary > currentSalary ? "+" : "-"}${Math.abs(expectedSalary - currentSalary)}`
      : "",
  );
  const [reason, setReason] = useState("");
  const [notInFreshlog, setNotInFreshlog] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  // A raise needs the "not a Freshlog session" confirmation (see the action).
  const parsed = parseAdjustmentAmount(amount);
  const raise = parsed !== null && parsed > 0;

  const decide = (approve: boolean) =>
    startTransition(async () => {
      const res = await decideHoursAdjustment(adjustmentId, {
        approve,
        amount,
        note: reason,
        notInFreshlog,
      });
      if (!res.ok) setError(res.error);
    });

  return (
    <div className="flex flex-col gap-2 rounded-xl bg-amber-50/60 p-3">
      <p className="text-xs text-ink">
        <span className="font-semibold">{who}</span> asks to change their hours salary: “{note}”
        {expectedSalary !== null && (
          <span className="text-muted-fg"> They expected ${expectedSalary.toLocaleString("en-US")}.</span>
        )}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-xs text-muted-fg">
          <span>Change by</span>
          <input
            type="text"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="+40 or -15"
            className={`${field} w-28 tabular-nums`}
          />
        </label>
        <input
          type="text"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={500}
          placeholder="Why (printed on the invoice, or sent to them)"
          className={`${field} min-w-0 flex-1`}
        />
      </div>
      {raise && (
        <label className="flex items-start gap-2 text-xs text-ink">
          <input
            type="checkbox"
            checked={notInFreshlog}
            onChange={(e) => setNotInFreshlog(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            This isn&rsquo;t for a session that is, or will be, in Freshlog.
            <span className="text-muted-fg">
              {" "}If it is, decline: they log it there and resend the request.
              Approving it here too would pay that session twice.
            </span>
          </span>
        </label>
      )}
      {error && <p className="text-xs font-semibold text-red-600">{error}</p>}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={isPending}
          onClick={() => decide(true)}
          className="rounded-full bg-brand px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-brand-dark disabled:opacity-60"
        >
          Approve change
        </button>
        <button
          type="button"
          disabled={isPending}
          onClick={() => decide(false)}
          className="rounded-full border border-line px-3 py-1.5 text-xs font-semibold text-red-600 transition hover:bg-canvas disabled:opacity-60"
        >
          Decline
        </button>
      </div>
    </div>
  );
}
