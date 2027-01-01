import * as z from "zod";

import {
  saveBirthday,
  saveNotepad,
  submitFeedback,
} from "@/app/dashboard/actions";
import { ensureAvatar } from "@/lib/assignAvatar";
import { closingOf } from "@/lib/closePeriod";
import { tashkentTodayYmd } from "@/lib/dailyReportTypes";
import {
  birthdaysOn,
  dailyReportPromptFor,
  marketingPromptFor,
  reconcileOnDashboard,
  signupsAtDoor,
  todaysReports,
} from "@/lib/dashboardData";
import { toStamp, toYmd } from "@/lib/dates";
import { MARKETING_DEPARTMENT } from "@/lib/marketing";
import type { ToolContext } from "@/lib/mcp/context";
import {
  data,
  day,
  defineTool,
  done,
  fromActionState,
  siteUrl,
  type AnyTool,
} from "@/lib/mcp/define";
import {
  currentPeriod,
  datesOf,
  deadlineOf,
  momentOf,
  scope,
} from "@/lib/mcp/tools/goals/shared";
import { NOTEPAD_MAX } from "@/lib/notepad";
import { unreadCountOf } from "@/lib/notificationList";
import { submissionNeedingPaymentDetails } from "@/lib/payroll";
import { prisma } from "@/lib/prisma";
import { goalPercent, isGoalComplete, weekPercent } from "@/lib/progress";

const onboarded = ({ facts }: ToolContext) => facts.onboarded();

const getDashboard = defineTool({
  name: "get_dashboard",
  title: "Get my dashboard",
  description:
    "Where the signed-in person stands now: their week or month and its unfinished goals, tasks assigned to them, fines still owed and rewards in US dollars, unread notifications, birthdays, and what is waiting on them. Like opening the dashboard, it also issues what has fallen due: this person's fines for goals or daily reports not sent in time, and the team's reminders.",
  group: "account",
  keywords: "today to do agenda this week day",
  kind: "read",
  // Among the reminders is payroll's, which goes out by email too.
  openWorld: true,
  input: z.object({ scope }).strict(),
  available: onboarded,
  run: async ({ user, facts }, { scope }) => {
    const seats = await facts.memberships();
    const inMarketing = seats.some(
      (seat) => seat.name.toLowerCase() === MARKETING_DEPARTMENT.toLowerCase(),
    );
    // First, so that a fine issued by this look is counted in it.
    await reconcileOnDashboard(user.id, {
      isMarketing: facts.isAdmin || inMarketing,
    });
    await ensureAvatar(user.id, user.email);

    const now = new Date();
    const isMonth = scope === "month";
    const period = await currentPeriod(user.id, scope);
    const [
      fines,
      rewards,
      tasks,
      unread,
      profile,
      report,
      content,
      door,
      reports,
      birthdays,
      unpayable,
    ] = await Promise.all([
      prisma.penalty.findMany({
        where: { userId: user.id, paidAt: null },
        select: { amount: true, paidAmount: true },
      }),
      prisma.bonus.aggregate({
        where: { userId: user.id },
        _sum: { amount: true },
      }),
      prisma.assignedTask.findMany({
        where: { userId: user.id, completedAt: null },
        orderBy: { createdAt: "desc" },
        select: { title: true, scope: true, deadline: true },
      }),
      unreadCountOf(user.id),
      prisma.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { birthday: true },
      }),
      dailyReportPromptFor(user, now),
      inMarketing ? marketingPromptFor(user.id).catch(() => null) : null,
      signupsAtDoor(facts.isAdmin, [...(await facts.leadsWithPowers())]),
      facts.isReportRecipient ? todaysReports(now) : null,
      birthdaysOn(tashkentTodayYmd(now)),
      submissionNeedingPaymentDetails(user.id),
    ]);
    const { canStartNextWeek } = closingOf(
      period,
      { isMonth, email: user.email },
      now,
    );

    return data({
      [scope]: {
        ...datesOf(period, scope),
        percent: weekPercent(period.goals),
        goals: period.goals.length,
        submitted: period.submittedAt ? momentOf(period.submittedAt) : null,
        locked: period.goalsLocked,
        // Only leads are ever reminded: a member's goals have no deadline.
        submit_reminder:
          period.submittedAt === null && (await facts.leadOf()).length > 0,
        dates_are_over: period.endDate.getTime() < now.getTime(),
        ...(isMonth ? {} : { next_week_can_be_started: canStartNextWeek }),
      },
      unfinished_goals: period.goals
        .filter((goal) => !isGoalComplete(goal))
        .map((goal) => ({
          goal_id: goal.id,
          title: goal.title,
          percent: goalPercent(goal),
          ...deadlineOf(goal.deadline && toStamp(goal.deadline)),
        })),
      open_assigned_tasks: tasks.map((task) => ({
        title: task.title,
        for: task.scope === "MONTHLY" ? "month" : "week",
        deadline: task.deadline ? toYmd(task.deadline) : null,
      })),
      fines_owed_usd: fines.reduce(
        (sum, fine) => sum + fine.amount - fine.paidAmount,
        0,
      ),
      rewards_usd: rewards._sum.amount ?? 0,
      unread_notifications: unread,
      birthdays_today: birthdays.map((one) => one.name),
      waiting_on_you: {
        birthday_missing: profile.birthday === null,
        ...(report
          ? {
              daily_report: {
                sent_today: report.sentTimeLabel,
                optional_today: report.optionalDay,
                yesterday_unsent_and_open_until_5am: report.yesterdayOpen,
              },
            }
          : {}),
        ...(content
          ? {
              content_plan: {
                shoots_to_report: content.awaitingReports,
                open_tasks: content.openTasks,
                overdue_tasks: content.overdueTasks,
                next_shoot: content.nextShootLabel,
              },
            }
          : {}),
        ...(door.count > 0
          ? { sign_ups: { count: door.count, summary: door.summary } }
          : {}),
        ...(unpayable
          ? {
              pay_request: {
                period: unpayable.periodLabel,
                missing:
                  "How to be paid is not on file for it. That can only be filled in on the website.",
                url: siteUrl("/payroll"),
              },
            }
          : {}),
      },
      ...(reports
        ? {
            todays_reports: reports.map((one) => ({
              name: one.name,
              sent: one.timeLabel,
              late: one.late,
              optional: one.optionalDay,
            })),
          }
        : {}),
      url: siteUrl(isMonth ? "/dashboard?view=month" : "/dashboard"),
    });
  },
});

const getNotepad = defineTool({
  name: "get_notepad",
  title: "Read my notepad",
  description:
    "The signed-in person's private notepad from their dashboard, whole. Only they can read it, and only the accounts that have a notepad see this tool.",
  group: "account",
  kind: "read",
  input: z.object({}).strict(),
  available: ({ facts }) => facts.hasNotepad,
  run: async ({ user }) => {
    const note = await prisma.notepad.findUnique({
      where: { userId: user.id },
      select: { body: true, updatedAt: true },
    });
    return data({
      text: note?.body ?? "",
      saved: note ? momentOf(note.updatedAt) : null,
    });
  },
});

const saveNotepadTool = defineTool({
  name: "save_notepad",
  title: "Write my notepad",
  description:
    "Replaces the whole of the signed-in person's private notepad. To add something, read it with get_notepad first and send the old text with the new. The text it replaced is in the answer and nowhere else afterwards. If their dashboard is open in a browser with the notepad being typed in, that copy is saved over this one.",
  group: "account",
  kind: "destructive",
  idempotent: true,
  input: z
    .object({
      text: z
        .string()
        .max(NOTEPAD_MAX)
        .describe(
          `All of the notepad from now on, up to ${NOTEPAD_MAX} characters. Empty clears it.`,
        ),
    })
    .strict(),
  available: ({ facts }) => facts.hasNotepad,
  run: async ({ user }, { text }) => {
    const before =
      (
        await prisma.notepad.findUnique({
          where: { userId: user.id },
          select: { body: true },
        })
      )?.body ?? "";
    if (before === text) return done("The notepad says that already.");
    return fromActionState(await saveNotepad(text), () =>
      before
        ? done("Saved the notepad.", { replaced_text: before })
        : done("Saved the notepad."),
    );
  },
});

const getBirthdaysToday = defineTool({
  name: "get_birthdays_today",
  title: "Whose birthday is it",
  description:
    "The teammates whose birthday is today in Tashkent, with a link to write to them on Telegram. Nobody's age or year of birth is said.",
  group: "account",
  kind: "read",
  input: z.object({}).strict(),
  available: onboarded,
  run: async ({ user }) => {
    const today = tashkentTodayYmd();
    return data({
      day: today,
      people: (await birthdaysOn(today)).map((one) => ({
        id: one.id,
        name: one.name,
        animal: one.emoji,
        you: one.id === user.id,
        ...(one.telegram && one.id !== user.id
          ? { telegram_url: `https://t.me/${one.telegram}` }
          : {}),
      })),
    });
  },
});

const setMyBirthday = defineTool({
  name: "set_my_birthday",
  title: "Set my birthday",
  description:
    "Puts the signed-in person's birthday on file when there is none yet, as the dashboard asks for it. The team is shown the day, never the year. One already on file is not touched: change that with update_profile.",
  group: "account",
  kind: "write",
  idempotent: true,
  input: z.object({ birthday: day("The date of birth.") }).strict(),
  available: onboarded,
  run: async ({ user }, { birthday }) => {
    const me = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { birthday: true },
    });
    if (me.birthday)
      return done(
        `There is a birthday on file already, ${toYmd(me.birthday)}, and it was left as it is. update_profile changes it.`,
      );
    return fromActionState(
      await saveBirthday(birthday),
      `Your birthday is on file: ${birthday}.`,
    );
  },
});

const sendFeedback = defineTool({
  name: "send_feedback",
  title: "Send feedback on FreshWeek",
  description:
    "Sends a message about FreshWeek itself, an idea or something broken, to the people who run it, with the signed-in person's name on it. It can't be taken back. One a minute at most.",
  group: "account",
  keywords: "report a bug problem idea suggestion",
  kind: "destructive",
  input: z
    .object({
      message: z
        .string()
        .trim()
        .min(1)
        .max(5000)
        .describe("What to tell them, in the person's words."),
    })
    .strict(),
  available: onboarded,
  run: async (_ctx, { message }) =>
    fromActionState(
      await submitFeedback(message),
      "Sent. Thank you for the feedback.",
    ),
});

export const dashboard: AnyTool[] = [
  getDashboard,
  getNotepad,
  saveNotepadTool,
  getBirthdaysToday,
  setMyBirthday,
  sendFeedback,
];
