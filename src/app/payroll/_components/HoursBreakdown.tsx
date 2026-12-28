// The Freshlog hours behind an hours-based salary: every session, its minutes,
// the rate in force on its day and its exact value, then the exact total and
// the whole dollars it rounds to once. Read-only everywhere — the filing form
// (a live preview), the filer's own request, the lead's desk and the finance
// panel all render this same breakdown, so everyone checks the same numbers.
//
// Sessions a student missed are not paid for now, so no line here is one. The
// filing form also lists the month's missed sessions under the breakdown, in a
// box of their own: counted apart, and in neither the hours nor the salary.

import type { ReactNode } from "react";
import {
  formatCents,
  formatMinutes,
  formatRate,
  HOURS_LINE_KIND_LABEL,
  lineCents,
  signedMoney,
  type HoursLineKind,
} from "@/lib/hoursPay";
import { formatMoney } from "@/lib/penalties";

export type HoursLineView = {
  key: string;
  date: string; // YYYY-MM-DD
  student: string;
  program: string;
  minutes: number;
  centsPerHour: number;
  noShow: boolean;
  extra: boolean;
  disputed: boolean;
  kind: HoursLineKind;
};

export type HoursAdjustmentView = {
  id: string;
  status: "PENDING" | "APPROVED" | "DECLINED" | "SUPERSEDED";
  note: string;
  expectedSalary: number | null;
  amount: number | null;
  decisionNote: string | null;
  requestedBy: string;
  decidedBy: string | null;
};

/** One month's missed sessions, read live from Freshlog (lib/hoursViews.ts). */
export type HoursMissedView = {
  /** "December" */
  month: string;
  sessions: { key: string; date: string; student: string; program: string; minutes: number }[];
};

export type HoursView = {
  /** Whole USD: the lines summed exactly, rounded once. */
  salary: number;
  lines: HoursLineView[];
  adjustments?: HoursAdjustmentView[];
  /** Only on the filing form's live preview; never part of `salary` or `lines`. */
  missed?: HoursMissedView;
};

function dayLabel(ymd: string): string {
  return new Date(`${ymd}T00:00:00.000Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

export function HoursBreakdown({ hours }: { hours: HoursView }) {
  const minutes = hours.lines.reduce((s, l) => s + l.minutes, 0);
  const added = hours.lines.reduce((s, l) => s + Math.max(l.minutes, 0), 0);
  const taken = hours.lines.reduce((s, l) => s + Math.max(-l.minutes, 0), 0);
  const exact = hours.lines.reduce((s, l) => s + lineCents(l), 0);
  const approved = (hours.adjustments ?? []).filter((a) => a.status === "APPROVED");
  const disputed = hours.lines.filter((l) => l.disputed && l.minutes > 0).length;
  const corrections = hours.lines.filter((l) => l.minutes < 0).length;

  return (
    <div className="border-t border-line pt-3">
      <div className="flex items-baseline justify-between gap-3">
        <h4 className="text-xs font-semibold text-ink">Freshlog hours</h4>
        <span className="shrink-0 text-xs font-bold tabular-nums text-ink">
          {taken > 0
            ? `${formatMinutes(added)} added, ${formatMinutes(taken)} taken back`
            : formatMinutes(minutes)}{" "}
          · {formatMoney(hours.salary)}
        </span>
      </div>
      <p className="mt-0.5 text-xs text-muted-fg">
        Every logged session that no earlier request paid.
        {corrections > 0 && " Corrections to sessions already paid show as negative lines."}
        {/* The box under the list says it when there are any. */}
        {!hours.missed?.sessions.length && " Sessions a student missed aren\u2019t paid for now."}
      </p>
      {(disputed > 0 || corrections > 0) && (
        <p className="mt-1.5 text-xs font-semibold text-amber-700">
          {[
            // Freshlog still pays these (lib/freshlog/contract.ts), and a bare
            // "disputed" left the mentor asking whether it does.
            disputed > 0 ? `${disputed} disputed by the student, still counted` : null,
            corrections > 0 ? `${corrections} correction${corrections === 1 ? "" : "s"} to earlier months` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      {hours.lines.length === 0 ? (
        <p className="mt-2 text-xs text-muted-fg">No unpaid sessions in Freshlog.</p>
      ) : (
        <ul className="mt-2 flex flex-col">
          {hours.lines.map((l) => {
            // What sort of session it is. On a phone this follows the program
            // and "disputed" follows the student, so each fits its line.
            const kindFlags = [
              l.noShow ? "no-show" : null,
              l.extra ? "extra" : null,
              HOURS_LINE_KIND_LABEL[l.kind] || null,
            ].filter(Boolean);
            const flags = [...kindFlags, l.disputed ? "disputed" : null].filter(Boolean);
            const flagTone = l.disputed || l.minutes < 0 ? "text-amber-700" : "text-muted-fg";
            return (
              <li key={l.key} className="border-t border-line py-1.5 text-xs first:border-t-0">
                {/* A phone: who and how much, then what for and the sum
                    behind it. On one line these wrapped into three. */}
                <SessionLines
                  title={`${dayLabel(l.date)} · ${l.student}`}
                  titleFlag={l.disputed && <span className={flagTone}>(disputed)</span>}
                  value={formatCents(lineCents(l))}
                  valueTone={l.minutes < 0 ? "text-red-600" : "text-ink"}
                  detail={l.program}
                  detailFlag={
                    kindFlags.length > 0 && (
                      <span className={flagTone}>({kindFlags.join(", ")})</span>
                    )
                  }
                  sum={`${formatMinutes(l.minutes)} × ${formatRate(l.centsPerHour)}`}
                />
                <div className="hidden items-start justify-between gap-3 sm:flex">
                  <span className="min-w-0 text-ink">
                    {dayLabel(l.date)} · {l.student}
                    <span className="text-muted-fg"> · {l.program}</span>
                    {flags.length > 0 && (
                      <span className={flagTone}>
                        {" "}
                        ({flags.join(", ")})
                      </span>
                    )}
                  </span>
                  <span
                    className={`shrink-0 text-right tabular-nums ${l.minutes < 0 ? "text-red-600" : "text-ink"}`}
                  >
                    {formatMinutes(l.minutes)} × {formatRate(l.centsPerHour)}
                    <span className="font-semibold"> = {formatCents(lineCents(l))}</span>
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {/* Only when the rounding changed something; otherwise it is the sum in
          the heading once more. */}
      {exact !== hours.salary * 100 && (
        <p className="mt-2 border-t border-line pt-1.5 text-right text-xs text-muted-fg tabular-nums">
          Exact {formatCents(exact)}, rounded once to {formatMoney(hours.salary)}
        </p>
      )}
      {hours.missed && hours.missed.sessions.length > 0 && <MissedSessions missed={hours.missed} />}
      {approved.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1">
          {approved.map((a) => (
            <li key={a.id} className="flex items-start justify-between gap-3 text-xs">
              <span className="min-w-0 text-ink">
                Adjustment approved by {a.decidedBy ?? "a lead"}
                {a.decisionNote && <span className="text-muted-fg"> — {a.decisionNote}</span>}
              </span>
              <span className="shrink-0 font-semibold tabular-nums text-ink">
                {signedMoney(a.amount ?? 0)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** One session on a phone, in two short lines. Wider screens have their own row. */
function SessionLines({
  title,
  titleFlag,
  value,
  valueTone = "",
  detail,
  detailFlag,
  sum,
}: {
  title: string;
  titleFlag?: ReactNode;
  value: string;
  valueTone?: string;
  detail: string;
  detailFlag?: ReactNode;
  /** The minutes and rate behind the amount; a missed session has neither. */
  sum?: string;
}) {
  return (
    <div className="sm:hidden">
      <div className="flex items-start justify-between gap-3">
        <span className={`min-w-0 ${valueTone && "text-ink"}`}>
          {title}
          {titleFlag && <> {titleFlag}</>}
        </span>
        <span className={`shrink-0 font-bold tabular-nums ${valueTone}`}>{value}</span>
      </div>
      <div className="flex items-start justify-between gap-3 text-muted-fg">
        <span className="min-w-0">
          {detail}
          {detailFlag && <> {detailFlag}</>}
        </span>
        {sum && <span className="shrink-0 tabular-nums">{sum}</span>}
      </div>
    </div>
  );
}

/**
 * The month's missed sessions, in a box of their own under the bill: time
 * only, no rate and no amount, because none of it is paid for now.
 */
function MissedSessions({ missed }: { missed: HoursMissedView }) {
  const minutes = missed.sessions.reduce((s, l) => s + l.minutes, 0);
  return (
    <div className="mt-3 rounded-lg border border-dashed border-line p-2.5">
      <div className="flex items-baseline justify-between gap-3">
        <h5 className="text-xs font-semibold text-ink">Missed in {missed.month} · not paid</h5>
        <span className="shrink-0 text-xs font-semibold tabular-nums text-muted-fg">
          {formatMinutes(minutes)}
        </span>
      </div>
      <p className="mt-0.5 text-xs text-muted-fg">
        Sessions a student missed aren&rsquo;t paid for now. They are counted
        here on their own and are not in the hours or the salary above.
      </p>
      <ul className="mt-1.5 flex flex-col">
        {missed.sessions.map((l) => (
          <li
            key={l.key}
            className="border-t border-line py-1.5 text-xs text-muted-fg first:border-t-0"
          >
            <SessionLines
              title={`${dayLabel(l.date)} · ${l.student}`}
              value={formatMinutes(l.minutes)}
              detail={l.program}
            />
            <div className="hidden items-start justify-between gap-3 sm:flex">
              <span className="min-w-0">
                {dayLabel(l.date)} · {l.student} · {l.program}
              </span>
              <span className="shrink-0 tabular-nums">{formatMinutes(l.minutes)}</span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A request's adjustment history, oldest first, for the filer and the lead. */
export function AdjustmentHistory({ adjustments }: { adjustments: HoursAdjustmentView[] }) {
  if (adjustments.length === 0) return null;
  const STATUS: Record<HoursAdjustmentView["status"], string> = {
    PENDING: "Waiting on a decision",
    APPROVED: "Approved",
    DECLINED: "Declined",
    SUPERSEDED: "Replaced when the request was refiled",
  };
  return (
    <ul className="flex flex-col gap-2">
      {adjustments.map((a) => (
        <li key={a.id} className="rounded-lg border border-line p-2.5 text-xs">
          <p className="text-ink">
            <span className="font-semibold">{a.requestedBy}</span> asked: “{a.note}”
            {a.expectedSalary !== null && (
              <span className="text-muted-fg"> (expected {formatMoney(a.expectedSalary)})</span>
            )}
          </p>
          <p className={`mt-1 ${a.status === "PENDING" ? "text-amber-700" : "text-muted-fg"}`}>
            {STATUS[a.status]}
            {a.status === "APPROVED" && a.amount !== null && ` · ${signedMoney(a.amount)}`}
            {a.decidedBy && a.status !== "SUPERSEDED" && ` by ${a.decidedBy}`}
            {a.decisionNote && ` — “${a.decisionNote}”`}
          </p>
        </li>
      ))}
    </ul>
  );
}
