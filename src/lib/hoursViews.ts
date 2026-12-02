// Server-only: read an hours request's lines and adjustments into the shapes
// the payroll screens render (app/payroll/_components/HoursBreakdown.tsx). One
// select and one mapper, so the filer, the lead and finance see the same thing.

import type {
  HoursAdjustmentView,
  HoursMissedView,
  HoursView,
} from "@/app/payroll/_components/HoursBreakdown";
import type { HoursMentor } from "@/lib/freshlog/contract";
import { hoursStartFor, type HoursLineKind } from "@/lib/hoursPay";

/** Spread into a PayrollSubmission `select`. */
export const HOURS_VIEW_SELECT = {
  hoursPay: true,
  hoursSalary: true,
  hoursLines: {
    orderBy: { position: "asc" },
    select: {
      id: true,
      sessionDate: true,
      student: true,
      program: true,
      minutes: true,
      centsPerHour: true,
      noShow: true,
      extra: true,
      disputed: true,
      kind: true,
    },
  },
  hoursAdjustments: {
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      status: true,
      note: true,
      expectedSalary: true,
      amount: true,
      decisionNote: true,
      requestedBy: { select: { name: true, email: true } },
      decidedBy: { select: { name: true, email: true } },
    },
  },
} as const;

type Row = {
  hoursPay: boolean;
  hoursSalary: number | null;
  hoursLines: {
    id: string;
    sessionDate: Date;
    student: string;
    program: string;
    minutes: number;
    centsPerHour: number;
    noShow: boolean;
    extra: boolean;
    disputed: boolean;
    kind: string;
  }[];
  hoursAdjustments: {
    id: string;
    status: HoursAdjustmentView["status"];
    note: string;
    expectedSalary: number | null;
    amount: number | null;
    decisionNote: string | null;
    requestedBy: { name: string | null; email: string | null };
    decidedBy: { name: string | null; email: string | null } | null;
  }[];
};

const nameOf = (u: { name: string | null; email: string | null } | null) =>
  u ? (u.name ?? u.email ?? "Someone") : null;

/** The view of a stored request's hours, or undefined when it has none. */
export function hoursViewOf(row: Row): HoursView | undefined {
  if (!row.hoursPay) return undefined;
  return {
    salary: row.hoursSalary ?? 0,
    lines: row.hoursLines.map((l) => ({
      key: l.id,
      date: l.sessionDate.toISOString().slice(0, 10),
      student: l.student,
      program: l.program,
      minutes: l.minutes,
      centsPerHour: l.centsPerHour,
      noShow: l.noShow,
      extra: l.extra,
      disputed: l.disputed,
      kind: l.kind as HoursLineKind,
    })),
    adjustments: row.hoursAdjustments.map((a) => ({
      id: a.id,
      status: a.status,
      note: a.note,
      expectedSalary: a.expectedSalary,
      amount: a.amount,
      decisionNote: a.decisionNote,
      requestedBy: nameOf(a.requestedBy) ?? "Someone",
      decidedBy: nameOf(a.decidedBy),
    })),
  };
}

/** A live bill (not yet filed) as a view, for the filing form's preview. */
export function hoursViewOfBill(bill: {
  salary: number;
  lines: {
    sessionId: string;
    sessionDate: string;
    student: string;
    program: string;
    minutes: number;
    centsPerHour: number;
    noShow: boolean;
    extra: boolean;
    disputed: boolean;
    kind: HoursLineKind;
  }[];
}): HoursView {
  return {
    salary: bill.salary,
    lines: bill.lines.map((l, i) => ({
      key: `${l.sessionId}-${i}`,
      date: l.sessionDate,
      student: l.student,
      program: l.program,
      minutes: l.minutes,
      centsPerHour: l.centsPerHour,
      noShow: l.noShow,
      extra: l.extra,
      disputed: l.disputed,
      kind: l.kind,
    })),
  };
}

/**
 * The sessions a student missed in one payroll month, for the filing form to
 * show apart from the bill. They are not paid for now, so they are on no
 * request and nothing is stored: this is read live from Freshlog's answer, for
 * the month being filed, from the day this mentor's hours started counting.
 */
export function missedViewOf(
  mentor: Pick<HoursMentor, "rates" | "missed">,
  period: { year: number; month: number },
): HoursMissedView {
  const key = `${period.year}-${String(period.month).padStart(2, "0")}`;
  const from = hoursStartFor(mentor.rates);
  return {
    month: new Date(Date.UTC(period.year, period.month - 1, 1)).toLocaleDateString("en-US", {
      month: "long",
      timeZone: "UTC",
    }),
    sessions: mentor.missed
      .filter((s) => s.date.startsWith(key) && from !== null && s.date >= from)
      .map((s) => ({
        key: s.id,
        date: s.date,
        student: s.student,
        program: s.program,
        minutes: s.minutes,
      })),
  };
}
