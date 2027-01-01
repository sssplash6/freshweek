import * as z from "zod";

import { sendDailyReport } from "@/app/daily-reports/actions";
import {
  reconcileDailyReportFines,
  reconcileDailyReportReminders,
} from "@/lib/dailyReportFines";
import {
  dailyReporterFirstName,
  dailyReportRecipient,
} from "@/lib/dailyReports";
import {
  DAILY_REPORTS_EPOCH,
  dayDeadline,
  dayLabel,
  isRequiredDay,
  MAX_DAILY_REPORT,
  type DailyReportStatus,
} from "@/lib/dailyReportTypes";
import {
  HISTORY_DAYS,
  reporterDays,
  reportsForReview,
  wasUpdated,
  type ReportDay,
} from "@/lib/dailyReportViews";
import { fromYmd, toYmd } from "@/lib/dates";
import {
  data,
  day,
  defineTool,
  done,
  fromActionState,
  id,
  NOT_FOUND,
  pageOf,
  paging,
  refused,
  type AnyTool,
} from "@/lib/mcp/define";
import { emailIsOn } from "@/lib/mcp/tools/changes";
import { prisma } from "@/lib/prisma";

/** Daily reports: a few people write one each weekday, and one person reads them. */

/** What /daily-reports does before it shows either side. Best-effort there too. */
async function catchUp() {
  await reconcileDailyReportFines().catch(() => {});
  await reconcileDailyReportReminders().catch(() => {});
}

const sentRow = (report: ReportDay["report"]) => ({
  sent_at: report?.submittedAt ?? null,
  updated_at: report && wasUpdated(report) ? report.lastSentAt : null,
  text: report?.content ?? null,
});

/** The days the page has a box for: today, and the last two weeks' that count. */
function openDays(days: Awaited<ReturnType<typeof reporterDays>>): ReportDay[] {
  return [
    days.today,
    ...(days.yesterdayOpen
      ? [
          {
            ymd: days.yesterdayYmd,
            status: "pending" as const,
            report: null,
          },
        ]
      : []),
    ...days.history,
  ];
}

const listMine = defineTool({
  name: "list_my_daily_reports",
  title: "My daily reports",
  description: `The signed-in person's own daily reports: today and the last ${HISTORY_DAYS} days, newest first, with the text, when each was sent and its status (sent, late, pending, missed), plus this week at a glance. A report is due by 5 AM Tashkent the next morning, Monday to Friday. As opening the page does, this also brings the reporters' fines for missed days up to date and sends the evening reminder if it is due.`,
  group: "reports",
  kind: "read",
  input: z.object({ ...paging(7, 5) }).strict(),
  available: ({ facts }) => facts.isDailyReporter,
  run: async ({ user }, page) => {
    await catchUp();
    const days = await reporterDays(user.id, new Date());
    const { items, ...rest } = pageOf(openDays(days), page);
    return data({
      today: days.today.ymd,
      this_week: days.week.map(({ ymd, status }) => ({ day: ymd, status })),
      days: items.map((one) => ({
        day: one.ymd,
        weekday: dayLabel(one.ymd),
        status: one.status,
        required: isRequiredDay(fromYmd(one.ymd)),
        due_by: dayDeadline(fromYmd(one.ymd)),
        ...sentRow(one.report),
      })),
      ...rest,
    });
  },
});

const send = defineTool({
  name: "send_daily_report",
  title: "Send a daily report",
  description: `Sends the signed-in person's report for one day, or a corrected one in its place. Every send notifies and emails the person who reads the reports, so show the text first. Days are Tashkent days: just after midnight people often mean yesterday, so name the day. Only today and days list_my_daily_reports shows. A late one doesn't take back its fine.`,
  group: "reports",
  keywords: "write submit file day",
  // It goes to somebody's inbox, and replaces a text that is not kept.
  kind: "destructive",
  openWorld: true,
  input: z
    .object({
      day: day("The day the report is about."),
      text: z
        .string()
        .trim()
        .min(1)
        .max(MAX_DAILY_REPORT)
        .describe("The whole report, plain text."),
      replace: z
        .boolean()
        .default(false)
        .describe(
          "true to replace a report already sent for that day. The old text is kept only in the answer.",
        ),
    })
    .strict(),
  available: ({ facts }) => facts.isDailyReporter,
  run: async ({ user }, { day: ymd, text, replace }) => {
    const days = await reporterDays(user.id, new Date());
    if (ymd > days.today.ymd)
      return refused("That day hasn't happened yet.", "day");
    const existing = openDays(days).find((one) => one.ymd === ymd);
    if (!existing)
      return refused(
        "FreshWeek takes no report for that day any more. list_my_daily_reports shows the days it does.",
        "day",
      );
    if (existing.report?.content.trim() === text)
      return refused(
        "That is the text already sent for that day, so nothing was sent.",
        "text",
      );
    if (existing.report && !replace)
      return refused(
        `A report for ${dayLabel(ymd)} was already sent. Send replace: true to put this one in its place.`,
        "replace",
      );
    const reader = await prisma.user.findFirst({
      where: {
        email: { equals: dailyReportRecipient(), mode: "insensitive" },
        NOT: { id: user.id },
      },
      select: { id: true },
    });
    const own =
      user.email?.toLowerCase() === dailyReportRecipient().toLowerCase();
    const told = [
      ...(reader ? ["notified"] : []),
      ...(emailIsOn() && !own ? ["emailed"] : []),
    ].join(" and ");
    return fromActionState(await sendDailyReport(ymd, text), () => {
      const late =
        !existing.report &&
        isRequiredDay(fromYmd(ymd)) &&
        Date.now() > dayDeadline(fromYmd(ymd)).getTime();
      return done(
        `${existing.report ? "Replaced" : "Sent"} your report for ${dayLabel(ymd)}. ${told ? `Its reader was ${told}.` : "Nobody was notified: its reader has no account here yet, and email is switched off."}${late ? " It counts as late: it was due by 5 AM the next morning." : ""}`,
        {
          day: ymd,
          ...(existing.report
            ? { replaced_text: existing.report.content }
            : {}),
        },
      );
    });
  },
});

const SHOWN: readonly DailyReportStatus[] = [
  "sent",
  "late",
  "missed",
  "pending",
];

const review = defineTool({
  name: "review_daily_reports",
  title: "Read the team's daily reports",
  description:
    "For the one person the daily reports go to: every reporter's text for one day, and which days of a month each sent, sent late, missed or still has open. As opening the page does, this also brings the reporters' fines for missed days up to date and sends the evening reminder if it is due.",
  group: "reports",
  kind: "read",
  input: z
    .object({
      day: day("The day to read. Leave out for today.").optional(),
      month: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Write the month as YYYY-MM.")
        .optional()
        .describe("The month to survey, YYYY-MM. Leave out for that day's."),
      person_id: id("Only this reporter, from an earlier answer.").optional(),
    })
    .strict(),
  available: ({ facts }) => facts.isReportRecipient,
  run: async ({ facts }, given) => {
    // Other admins have no window into the reports.
    if (!facts.isReportRecipient) return refused(NOT_FOUND);
    await catchUp();
    const view = await reportsForReview(
      {
        dayParam: given.day,
        monthParam: given.month ?? given.day?.slice(0, 7),
      },
      new Date(),
    );
    // The page moves an impossible choice to the nearest day it has. Said here,
    // or the answer would be about another day than the one asked for.
    if (given.day && given.day > view.todayYmd)
      return refused("That day hasn't happened yet.", "day");
    if (given.month && given.month !== view.month)
      return refused(
        `Reports run from ${view.epochMonth} to ${view.currentMonth}.`,
        "month",
      );
    const reporters = view.reporters.filter(
      (one) => given.person_id === undefined || one.id === given.person_id,
    );
    if (given.person_id && reporters.length === 0)
      return refused(NOT_FOUND, "person_id");
    const month = Array.from(
      { length: view.monthDays },
      (_, i) => new Date(view.monthFirst.getTime() + i * 86_400_000),
    ).filter(
      (one) =>
        toYmd(one) <= view.todayYmd &&
        one.getTime() >= DAILY_REPORTS_EPOCH.getTime(),
    );
    return data({
      day: view.selectedYmd,
      weekday: dayLabel(view.selectedYmd),
      required: isRequiredDay(view.selected),
      month: view.month,
      reporters: reporters.map((one) => ({
        person_id: one.id,
        name: dailyReporterFirstName(one.email, one.name),
        status: view.statusFor(one.id, view.selected),
        ...sentRow(view.reportOf(one.id, view.selectedYmd)),
        month: Object.fromEntries(
          SHOWN.map((status) => [
            status,
            month
              .filter((at) => view.statusFor(one.id, at) === status)
              .map(toYmd),
          ]),
        ),
      })),
    });
  },
});

export const dailyTools: AnyTool[] = [listMine, send, review];
