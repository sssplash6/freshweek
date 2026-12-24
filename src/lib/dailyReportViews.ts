// Server-only: the two sides of daily reports, read. Neither asks who is
// looking. /daily-reports does before it calls: the first is for the reporter
// whose reports they are, the second for the one reader of everybody's.

import { prisma } from "@/lib/prisma";
import { fromYmd, toYmd } from "@/lib/dates";
import {
  DAILY_REPORTS_EPOCH,
  dayDeadline,
  isRequiredDay,
  reportStatus,
  tashkentTodayYmd,
  type DailyReportStatus,
} from "@/lib/dailyReportTypes";
import { dailyReporterEmails } from "@/lib/dailyReports";

const DAY_MS = 86_400_000;

/** How many days before today a reporter sees, and may still write or edit. */
export const HISTORY_DAYS = 14;

type SentReport = { content: string; submittedAt: Date; lastSentAt: Date };

/** Sent again in earnest, rather than twice in the same minute. */
export function wasUpdated(report: SentReport): boolean {
  return report.lastSentAt.getTime() - report.submittedAt.getTime() > 60_000;
}

export type ReportDay = {
  ymd: string;
  status: DailyReportStatus;
  report: SentReport | null;
};

/** Today's report, this week's rhythm, and the recent record, for one reporter. */
export async function reporterDays(userId: string, now: Date) {
  const todayYmd = tashkentTodayYmd(now);
  const today = fromYmd(todayYmd);

  const reports = await prisma.dailyReport.findMany({
    where: {
      userId,
      day: { gte: new Date(today.getTime() - HISTORY_DAYS * DAY_MS) },
    },
    select: { day: true, content: true, submittedAt: true, lastSentAt: true },
  });
  const byYmd = new Map(reports.map((r) => [toYmd(r.day), r]));
  const on = (day: Date): ReportDay => {
    const ymd = toYmd(day);
    const report = byYmd.get(ymd) ?? null;
    return {
      ymd,
      status: reportStatus(day, report?.submittedAt ?? null, now),
      report,
    };
  };

  // The 5 AM grace window: between midnight and 5 AM Tashkent, yesterday's
  // report is still unsent-but-on-time — and it's the one the late-night
  // writer actually came to send, so it gets its own composer up top rather
  // than hiding until it turns "missed" at 5 AM.
  const yesterday = new Date(today.getTime() - DAY_MS);
  const yesterdayYmd = toYmd(yesterday);
  const yesterdayOpen =
    !byYmd.has(yesterdayYmd) &&
    isRequiredDay(yesterday) &&
    now.getTime() < dayDeadline(yesterday).getTime();

  // This week, Monday first.
  const monday = new Date(
    today.getTime() - ((today.getUTCDay() + 6) % 7) * DAY_MS,
  );
  const week = Array.from({ length: 7 }, (_, i) =>
    on(new Date(monday.getTime() + i * DAY_MS)),
  );

  // The recent record: every sent day, plus the holes that count (missed
  // weekdays) and any still-open day (an unsent weekend yesterday before its
  // 5 AM cutoff — a required yesterday gets the composer card instead).
  // Quiet weekends stay out of the list.
  const history: ReportDay[] = [];
  for (let i = 1; i <= HISTORY_DAYS; i++) {
    const day = on(new Date(today.getTime() - i * DAY_MS));
    if (day.ymd === yesterdayYmd && yesterdayOpen) continue;
    if (!day.report && day.status !== "missed" && day.status !== "pending")
      continue;
    history.push(day);
  }

  return { today: on(today), yesterdayYmd, yesterdayOpen, week, history };
}

/**
 * A month of everybody's reporting, and one day of it to read. The month is
 * clamped between the feature's first and the current one, the day to one that
 * has come.
 */
export async function reportsForReview(
  { monthParam, dayParam }: { monthParam?: string; dayParam?: string },
  now: Date,
) {
  const todayYmd = tashkentTodayYmd(now);
  const currentMonth = todayYmd.slice(0, 7);
  const epochMonth = toYmd(DAILY_REPORTS_EPOCH).slice(0, 7);

  let month = /^\d{4}-\d{2}$/.test(monthParam ?? "")
    ? monthParam!
    : currentMonth;
  if (month > currentMonth) month = currentMonth;
  if (month < epochMonth) month = epochMonth;
  const selectedYmd =
    /^\d{4}-\d{2}-\d{2}$/.test(dayParam ?? "") && dayParam! <= todayYmd
      ? dayParam!
      : todayYmd;

  // Reporters, in the configured order.
  const emails = dailyReporterEmails();
  const users = await prisma.user.findMany({
    where: { email: { in: emails, mode: "insensitive" } },
    select: { id: true, name: true, email: true, avatar: true },
  });
  const rank = (u: { email: string | null }) =>
    emails.indexOf((u.email ?? "").toLowerCase());
  const reporters = [...users].sort((a, b) => rank(a) - rank(b));

  // Every report in the viewed month, plus the selected day if it lies outside.
  const monthFirst = fromYmd(`${month}-01`);
  const monthDays = new Date(
    Date.UTC(monthFirst.getUTCFullYear(), monthFirst.getUTCMonth() + 1, 0),
  ).getUTCDate();
  const monthLast = new Date(monthFirst.getTime() + (monthDays - 1) * DAY_MS);
  const selected = fromYmd(selectedYmd);
  const reports = await prisma.dailyReport.findMany({
    where: {
      userId: { in: reporters.map((r) => r.id) },
      OR: [{ day: { gte: monthFirst, lte: monthLast } }, { day: selected }],
    },
    select: {
      userId: true,
      day: true,
      content: true,
      submittedAt: true,
      lastSentAt: true,
    },
  });
  const byUserDay = new Map(
    reports.map((r) => [`${r.userId}:${toYmd(r.day)}`, r]),
  );

  const reportOf = (userId: string, ymd: string) =>
    byUserDay.get(`${userId}:${ymd}`) ?? null;
  const statusFor = (userId: string, day: Date): DailyReportStatus =>
    reportStatus(day, reportOf(userId, toYmd(day))?.submittedAt ?? null, now);

  return {
    todayYmd,
    currentMonth,
    epochMonth,
    month,
    monthFirst,
    monthDays,
    selectedYmd,
    selected,
    reporters,
    reportOf,
    statusFor,
  };
}
