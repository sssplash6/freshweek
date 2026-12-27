"use client";

import { ChevronIcon } from "@/app/dashboard/_components/icons";
import { useState, useTransition } from "react";
import {
  ATTENDANCE_LABEL,
  formatMoney,
  MEETING_LATE_PENALTY,
  type AttendanceStatus,
} from "@/lib/penalties";
import { setAttendance } from "../actions";

export type RosterEntry = {
  id: string;
  name: string;
  emoji: string;
  bg: string;
  status: AttendanceStatus | null;
  fine: number | null;
};

const STATUSES: AttendanceStatus[] = ["ATTENDED", "LATE", "SKIPPED", "EXCUSED"];

export function AttendancePanel({
  meetingLabel,
  roster,
}: {
  meetingLabel: string;
  roster: RosterEntry[];
}) {
  const [open, setOpen] = useState(false);

  if (roster.length === 0) {
    return <p className="text-sm text-muted-fg">No people yet.</p>;
  }

  const marked = roster.filter((r) => r.status != null).length;
  const skipped = roster.filter((r) => r.status === "SKIPPED").length;

  return (
    <div className="panel-flush">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="group flex w-full items-center justify-between gap-3 py-2 text-left transition hover:row-wash"
      >
        <span className="text-sm font-medium text-ink">
          {marked}/{roster.length} marked
          {skipped > 0 && (
            <span className="ml-2 text-xs font-medium text-red-600">
              {skipped} skipped
            </span>
          )}
        </span>
        <ChevronIcon className={`h-3.5 w-3.5 shrink-0 text-muted-fg transition group-hover:text-ink ${open ? "-rotate-90" : "rotate-90"}`} />
      </button>
      {open && (
        <ul className="rise-in flex flex-col border-t border-line">
          {roster.map((r) => (
            <RosterRow key={r.id} entry={r} meetingLabel={meetingLabel} />
          ))}
        </ul>
      )}
    </div>
  );
}

function RosterRow({
  entry: r,
}: {
  entry: RosterEntry;
  meetingLabel: string;
}) {
  const [isPending, startTransition] = useTransition();
  // LATE and SKIPPED bill the person, so they ask before firing. The other two
  // are free and stay one-click — marking a roster shouldn't need four
  // confirmations. Nothing here is permanent: recomputeMeetingPenalties derives
  // the fines from attendance history, so re-marking someone clears them.
  const [pending, setPending] = useState<AttendanceStatus | null>(null);
  const fines = (s: AttendanceStatus) => s === "LATE" || s === "SKIPPED";

  function mark(status: AttendanceStatus) {
    if (status === r.status) return;
    startTransition(async () => {
      await setAttendance(r.id, status);
    });
  }

  function choose(status: AttendanceStatus) {
    if (status === r.status) return;
    if (fines(status)) {
      setPending(status);
      return;
    }
    mark(status);
  }

  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line py-2 first:border-t-0">
      <span
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-lg ${r.bg}`}
        aria-hidden="true"
      >
        {r.emoji}
      </span>
      <div className="min-w-0 flex-1 max-sm:basis-3/4">
        <p className="truncate text-sm font-medium text-ink">{r.name}</p>
        {(r.status === "SKIPPED" || r.status === "LATE") && r.fine != null && (
          <p className="text-xs font-medium text-red-600">
            {`Fined ${formatMoney(r.fine)} · re-mark them to clear it`}
          </p>
        )}
      </div>

      {pending ? (
        <div className="flex shrink-0 items-center gap-1.5 max-sm:pl-12">
          <span className="text-xs text-muted-fg">
            {pending === "LATE"
              ? `Fine ${formatMoney(MEETING_LATE_PENALTY)}?`
              : "Issue a skip fine?"}
          </span>
          <button
            type="button"
            onClick={() => setPending(null)}
            className="rounded-full border border-line px-2.5 py-1 text-xs font-medium text-muted-fg transition hover:bg-canvas"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={() => {
              const next = pending;
              setPending(null);
              mark(next);
            }}
            className="rounded-full border border-red-300 bg-red-50 px-2.5 py-1 text-xs font-medium text-red-600 transition hover:bg-red-100 disabled:opacity-50"
          >
            {ATTENDANCE_LABEL[pending]}
          </button>
        </div>
      ) : (
      <div className="flex shrink-0 items-center gap-1 max-sm:pl-12" role="group">
        {STATUSES.map((s) => {
          const active = r.status === s;
          return (
            <button
              key={s}
              type="button"
              disabled={isPending}
              onClick={() => choose(s)}
              aria-pressed={active}
              className={`rounded-full px-2.5 py-1 text-xs font-medium transition disabled:opacity-50 max-sm:px-2 ${
                active
                  ? s === "SKIPPED"
                    ? "bg-red-50 font-semibold text-red-700"
                    : s === "LATE"
                      ? "bg-orange-50 font-semibold text-orange-700"
                      : s === "EXCUSED"
                        ? "bg-amber-50 font-semibold text-amber-800"
                        : "bg-brand-soft font-semibold text-brand"
                  : "border border-line text-muted-fg hover:bg-canvas hover:text-ink"
              }`}
            >
              {ATTENDANCE_LABEL[s]}
            </button>
          );
        })}
      </div>
      )}
    </li>
  );
}
