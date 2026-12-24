// Server-only: the parts of the dashboard that are not the goals themselves.
// Each is asked for by the page and by the MCP connector's get_dashboard
// (lib/mcp/tools/account/dashboard.ts), so an app and the website say the same.

import type { TodaysReportRow } from "@/app/dashboard/_components/TodaysReports";
import { resolveAvatar } from "@/lib/avatar";
import { celebratesOn } from "@/lib/birthdays";
import {
  reconcileDailyReportFines,
  reconcileDailyReportReminders,
} from "@/lib/dailyReportFines";
import {
  dailyReporterEmails,
  dailyReporterFirstName,
  isDailyReporter,
} from "@/lib/dailyReports";
import {
  dayDeadline,
  formatTimeTz,
  isRequiredDay,
  tashkentTodayYmd,
} from "@/lib/dailyReportTypes";
import { formatDateTimeTz, fromYmd, toYmd } from "@/lib/dates";
import { reconcilePayrollReminders } from "@/lib/payroll";
import { prisma } from "@/lib/prisma";
import { reconcileShootReminders } from "@/lib/shootReminders";
import { reconcileSubmissionFines } from "@/lib/submissionFines";

/**
 * What falls due when somebody opens their dashboard. There is no cron: every
 * step is idempotent and best-effort, so none may block the page.
 */
export async function reconcileOnDashboard(
  userId: string,
  { isMarketing }: { isMarketing: boolean },
): Promise<void> {
  // Enforce the weekly submission deadline for this person: if they've missed
  // Sunday 12:00 (or the Monday meeting escalation) without submitting, this
  // issues/updates their fine so it shows on this very load. Idempotent and
  // best-effort — never block the dashboard on it.
  await reconcileSubmissionFines({ userId }).catch(() => {});

  // Fire the monthly payroll filing reminder when its 09:00 slot has passed —
  // the same lazy no-cron pattern; claims once per period, so this is a cheap
  // read on every load after that. Best-effort like the sweep above.
  await reconcilePayrollReminders().catch(() => {});

  // Same treatment for daily reports: fine this person's missed 5 AM
  // deadlines, and fire the 21:00 "not sent yet" nudge for the whole roster
  // once its slot has passed (claimed once per day).
  await reconcileDailyReportFines({ userId }).catch(() => {});
  await reconcileDailyReportReminders().catch(() => {});

  // Same lazy no-cron treatment for the marketing content plan: for a
  // department member (or an admin), fire the coming-up nudge for every
  // assigned shoot that entered its 24h window — claimed per shoot, so this
  // is a cheap read on every load after that.
  if (isMarketing) {
    await reconcileShootReminders().catch(() => {});
  }
}

/**
 * Who is waiting at this viewer's door, for the header button.
 *
 * A lead sees sign-ups who named one of the departments they lead — their
 * own doorstep, and the same scope their alert used. An admin sees the whole
 * queue, unnamed requests included: tech@ is on every sign-up alert exactly
 * so the unowned ones have an owner. Everyone else queries nothing and
 * renders nothing.
 */
export async function signupsAtDoor(
  viewerIsAdmin: boolean,
  myDoorIds: string[],
): Promise<{ count: number; summary: string }> {
  const atMyDoor =
    viewerIsAdmin || myDoorIds.length > 0
      ? await prisma.user.findMany({
          where: {
            approvedAt: null,
            ...(viewerIsAdmin
              ? {}
              : { requestedDepartmentId: { in: myDoorIds } }),
          },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            name: true,
            email: true,
            requestedDepartment: { select: { name: true } },
          },
        })
      : [];
  // Named, because a button that says "1" tells you nothing about whether to
  // stop what you're doing.
  const summary =
    atMyDoor.length === 1
      ? `${atMyDoor[0].name ?? atMyDoor[0].email ?? "Someone"} is waiting to join ${
          atMyDoor[0].requestedDepartment?.name ?? "the team"
        }`
      : `${atMyDoor.length} people are waiting to join${
          viewerIsAdmin ? "" : " your departments"
        }`;
  return { count: atMyDoor.length, summary };
}

/** What on /marketing is waiting on this member. */
export async function marketingPromptFor(userId: string) {
  const at = new Date();
  const todayUtc = fromYmd(tashkentTodayYmd(at));
  const [awaitingReports, openTasks, overdueTasks, nextShoot] =
    await Promise.all([
      prisma.contentShoot.count({
        where: { assigneeId: userId, reportedAt: null, shootAt: { lte: at } },
      }),
      prisma.marketingTask.count({
        where: { assigneeId: userId, completedAt: null },
      }),
      prisma.marketingTask.count({
        where: {
          assigneeId: userId,
          completedAt: null,
          dueOn: { lt: todayUtc },
        },
      }),
      prisma.contentShoot.findFirst({
        where: { assigneeId: userId, reportedAt: null, shootAt: { gt: at } },
        orderBy: { shootAt: "asc" },
        select: { title: true, shootAt: true },
      }),
    ]);
  return {
    awaitingReports,
    openTasks,
    overdueTasks,
    nextShootLabel: nextShoot
      ? `“${nextShoot.title}” — ${formatDateTimeTz(nextShoot.shootAt)}`
      : null,
  };
}

/** Where a daily reporter's own report stands today. Null for everybody else, who owes none. */
export async function dailyReportPromptFor(
  user: { id: string; email: string | null | undefined },
  now: Date,
): Promise<{
  sentTimeLabel: string | null;
  optionalDay: boolean;
  yesterdayOpen: boolean;
} | null> {
  if (!isDailyReporter(user.email)) return null;
  const userId = user.id;
  const reportDay = fromYmd(tashkentTodayYmd(now));
  const ownTodayReport = await prisma.dailyReport.findUnique({
    where: { userId_day: { userId, day: reportDay } },
    select: { submittedAt: true },
  });
  // Between midnight and 5 AM Tashkent, yesterday's report is still open —
  // the prompt nags about that day, not today's barely-started one.
  const reportYesterday = new Date(reportDay.getTime() - 86_400_000);
  const yesterdayOpen =
    isRequiredDay(reportYesterday) &&
    now.getTime() < dayDeadline(reportYesterday).getTime() &&
    !(await prisma.dailyReport.findUnique({
      where: { userId_day: { userId, day: reportYesterday } },
      select: { id: true },
    }));
  return {
    sentTimeLabel: ownTodayReport
      ? formatTimeTz(ownTodayReport.submittedAt)
      : null,
    optionalDay: !isRequiredDay(reportDay),
    yesterdayOpen,
  };
}

/** Today's reports, one row per reporter. For the reports' reader alone: ask `isDailyReportRecipient` first. */
export async function todaysReports(now: Date): Promise<TodaysReportRow[]> {
  const reportDay = fromYmd(tashkentTodayYmd(now));
  const reporterOrder = dailyReporterEmails();
  const reporters = await prisma.user.findMany({
    where: { email: { in: reporterOrder, mode: "insensitive" } },
    select: {
      id: true,
      name: true,
      email: true,
      avatar: true,
      dailyReports: {
        where: { day: reportDay },
        select: { content: true, submittedAt: true },
      },
    },
  });
  const rank = (e: string | null) =>
    reporterOrder.indexOf((e ?? "").toLowerCase());
  return [...reporters]
    .sort((a, b) => rank(a.email) - rank(b.email))
    .map((r) => {
      const report = r.dailyReports[0] ?? null;
      const av = resolveAvatar(r.avatar, r.email ?? r.name);
      return {
        id: r.id,
        name: dailyReporterFirstName(r.email, r.name),
        emoji: av.emoji,
        bg: av.bg,
        timeLabel: report ? formatTimeTz(report.submittedAt) : null,
        late:
          report != null &&
          report.submittedAt.getTime() > dayDeadline(reportDay).getTime(),
        optionalDay: !isRequiredDay(reportDay),
        content: report?.content ?? null,
      };
    });
}

/**
 * Whose birthday falls on the company's calendar day. The whole team is a
 * dozen-odd rows and Prisma has no date-part filter (month/day matching
 * would mean raw SQL), so the day is matched here — see lib/birthdays.ts for
 * the rule, leap day included. Same population as /team: approved, named.
 *
 * The birthday itself stays here: nobody's year is anybody else's business.
 */
export async function birthdaysOn(dayYmd: string) {
  const birthdayRows = await prisma.user.findMany({
    where: {
      name: { not: null },
      approvedAt: { not: null },
      birthday: { not: null },
    },
    select: {
      id: true,
      name: true,
      email: true,
      avatar: true,
      telegramUsername: true,
      birthday: true,
    },
    orderBy: [{ name: "asc" }, { email: "asc" }],
  });
  return birthdayRows
    .filter((u) => u.birthday && celebratesOn(toYmd(u.birthday), dayYmd))
    .map((u) => {
      const av = resolveAvatar(u.avatar, u.email ?? u.name);
      return {
        id: u.id,
        name: u.name ?? u.email ?? "A teammate",
        emoji: av.emoji,
        bg: av.bg,
        telegram: u.telegramUsername,
      };
    });
}
