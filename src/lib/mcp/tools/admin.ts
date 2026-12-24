import * as z from "zod";

import { moveUserWeekToCurrent, setAttendance } from "@/app/admin/actions";
import {
  adminAssignedTasks,
  adminTeam,
  outstandingFines,
  periodStats,
  recentBonuses,
  recentFeedback,
  recentFines,
  recentLateWeeks,
  recentMondayMeetings,
  sweepTeamFines,
  thisCycleWeek,
  thisMondayMeeting,
} from "@/lib/adminPanel";
import { formatYmd, toYmd } from "@/lib/dates";
import { currentSubmissionCycle } from "@/lib/lateness";
import {
  data,
  defineTool,
  done,
  fromThrowing,
  id,
  NOT_FOUND,
  pageOf,
  paging,
  refused,
  siteUrl,
  type AnyTool,
} from "@/lib/mcp/define";
import type { ToolContext } from "@/lib/mcp/context";
import {
  counted,
  PERIODS,
  personDetails,
  personRow,
} from "@/lib/mcp/tools/admin/people";
import { performanceReport } from "@/lib/mcp/tools/admin/performance";
import { nameOf } from "@/lib/mcp/tools/departments/lookup";
import { listOf } from "@/lib/mcp/tools/goals/shared";
import { moneyOf } from "@/lib/mcp/tools/penalties/money";
import { alone, aloneAll } from "@/lib/mcp/turns";
import { currentMeetingSlot } from "@/lib/meetings";
import {
  formatMoney,
  PENALTY_LABEL,
  type AttendanceStatus,
} from "@/lib/penalties";
import { pendingSignups } from "@/lib/pendingSignups";
import { prisma } from "@/lib/prisma";
import { isExpectedLead } from "@/lib/team";
import { getWeekBounds } from "@/lib/weeks";

/** What only the admin list may do: the admin panel, tab by tab. */

const admins = ({ facts }: ToolContext) => facts.isAdmin;

/** Said by every read that does what opening the page does. */
const SWEEPS =
  "Late fines are brought up to date first, as when the admin page is opened, which can fine someone.";

const overview = defineTool({
  name: "admin_overview",
  title: "Admin overview",
  description: `Admins only. The whole team in numbers, for this week, last week and this month: goals set and done, average percent, leads who didn't close last week, fines still owed, sign-ups waiting. goals_pdf_url is the leads' weekly goals as a PDF, for the person to open. ${SWEEPS}`,
  group: "admin",
  kind: "read",
  input: z.object({}).strict(),
  available: admins,
  run: async () => {
    await sweepTeamFines();
    const cycle = currentSubmissionCycle();
    const [team, owed, waiting, meeting] = await Promise.all([
      adminTeam(),
      outstandingFines(),
      pendingSignups(),
      thisMondayMeeting(),
    ]);
    const [current, previous, month] = PERIODS.map((period) =>
      team.map((u) => personRow(u, period, cycle)),
    );
    const stats = (rows: typeof current) => {
      const all = periodStats(rows.map(counted));
      return {
        people_with_goals: all.activeCount,
        goals_set: all.totalGoals,
        goals_done: all.totalCompleted,
        average_percent_done: all.avg,
      };
    };
    const leads = team.filter((u) => isExpectedLead(u.memberships));
    const marked = new Set(meeting?.attendances.map((a) => a.userId));
    const week = getWeekBounds(cycle.weekStart);
    return data({
      people: team.length,
      current_week: {
        from: toYmd(week.start),
        to: toYmd(week.end),
        ...stats(current),
      },
      previous_week: {
        ...stats(previous),
        leads: leads.length,
        leads_who_did_not_close: previous.filter(
          (row) => "did_not_close" in row && row.did_not_close,
        ).length,
      },
      month: stats(month),
      fines_owed_usd: owed,
      signups_waiting: waiting.length,
      monday_meeting: {
        at: currentMeetingSlot(),
        leads: leads.length,
        leads_marked: leads.filter((u) => marked.has(u.id)).length,
      },
      goals_pdf_url: siteUrl("/admin/goals-report"),
    });
  },
});

const listPeople = defineTool({
  name: "admin_list_people",
  title: "Everyone's goals and standing",
  description: `Admins only. Everybody, leads first, with one period's goals in numbers, when they submitted, fines owed and bonuses. details adds the goals themselves, assigned tasks, open fines and bonuses, with ids. already_on_later_week and stuck_on_earlier_week are for move_user_week_to_current. ${SWEEPS}`,
  group: "admin",
  keywords: "who has not submitted goals employees",
  kind: "read",
  input: z
    .object({
      period: z
        .enum(PERIODS)
        .default("current_week")
        .describe(
          "current_week is the week goals are due for now: from the Sunday deadline on, the coming one.",
        ),
      filter: z
        .enum(["all", "submitted", "not_submitted"])
        .default("all")
        .describe("not_submitted holds only leads, who owe it."),
      person_id: id("Only this person, with details.").optional(),
      details: z
        .boolean()
        .default(false)
        .describe("True for the goals and the rest. Ask for 10 at a time."),
      ...paging(100, 30),
    })
    .strict(),
  available: admins,
  run: async (_ctx, { period, filter, person_id, details, ...page }) => {
    await sweepTeamFines();
    const cycle = currentSubmissionCycle();
    const full = details || person_id !== undefined;
    const [team, tasks] = await Promise.all([
      adminTeam(person_id),
      full ? adminAssignedTasks(person_id) : [],
    ]);
    if (person_id !== undefined && team.length === 0)
      return refused(NOT_FOUND, "person_id");
    const rows = team
      .map((u) => ({ u, row: personRow(u, period, cycle) }))
      .filter(({ row }) =>
        filter === "submitted"
          ? row.submitted_at !== null
          : filter === "not_submitted"
            ? row.owes_weekly_submission && row.submitted_at === null
            : true,
      )
      // The page's two groups. The sort is stable, so each stays by name.
      .sort(
        (a, b) =>
          Number(b.row.owes_weekly_submission) -
          Number(a.row.owes_weekly_submission),
      );
    const { items, ...rest } = pageOf(rows, page);
    return data({
      period,
      people: items.map(({ u, row }) => ({
        ...row,
        ...(full && personDetails(u, period, cycle, tasks)),
      })),
      ...rest,
    });
  },
});

const LOGS = ["fines", "bonuses", "late_weeks", "feedback"] as const;

async function logRows(kind: (typeof LOGS)[number]): Promise<object[]> {
  switch (kind) {
    case "fines":
      return (await recentFines()).map((p) => ({
        id: p.id,
        name: nameOf(p.user),
        kind: PENALTY_LABEL[p.type],
        amount_usd: p.amount,
        note: p.note,
        at: p.createdAt,
      }));
    case "bonuses":
      return (await recentBonuses()).map((b) => ({
        id: b.id,
        name: nameOf(b.user),
        amount_usd: b.amount,
        note: b.note,
        at: b.createdAt,
        paid_out: b.payrollSubmissionId !== null,
      }));
    case "late_weeks":
      return (await recentLateWeeks()).map((w) => ({
        name: nameOf(w.user),
        week_from: toYmd(w.startDate),
        week_to: toYmd(w.endDate),
        started_at: w.createdAt,
      }));
    case "feedback":
      return (await recentFeedback()).map((f) => ({
        from: f.userEmail ?? "anonymous",
        message: f.message,
        at: f.createdAt,
      }));
  }
}

const listLogs = defineTool({
  name: "admin_list_logs",
  title: "Recent fines, bonuses, late weeks or feedback",
  description:
    "Admins only. The latest of one kind across the whole team, newest first: 30 fines, 30 bonuses, 25 weeks submitted late or 20 pieces of feedback about FreshWeek. Fines are as they were given, settled ones too, so don't add them up as money owed.",
  group: "admin",
  kind: "read",
  input: z
    .object({
      kind: z.enum(LOGS).describe("Which log."),
      ...paging(30, 30),
    })
    .strict(),
  available: admins,
  run: async (_ctx, { kind, ...page }) => {
    if (kind === "fines") await sweepTeamFines();
    const { items, ...rest } = pageOf(await logRows(kind), page);
    return data({ kind, entries: items, ...rest });
  },
});

const listAssignedTasks = defineTool({
  name: "admin_list_assigned_tasks",
  title: "Everything assigned to anyone",
  description:
    "Admins only. Every goal an admin or a lead assigned to anybody, open ones first: whose, weekly or monthly, deadline, note, done or not. Its ids are for edit_assigned_task and delete_assigned_task.",
  group: "admin",
  kind: "read",
  input: z
    .object({
      status: z
        .enum(["all", "open", "done"])
        .default("all")
        .describe("Which ones."),
      person_id: id("Only what this person was assigned.").optional(),
      ...paging(100, 50),
    })
    .strict(),
  available: admins,
  run: async (_ctx, { status, person_id, ...page }) => {
    const all = await adminAssignedTasks(person_id);
    const isDone = (t: (typeof all)[number]) => t.completedAt !== null;
    // What is open is what people ask about.
    const sorted = [
      ...all.filter((t) => !isDone(t)),
      ...all.filter(isDone),
    ].filter((t) => status === "all" || isDone(t) === (status === "done"));
    const { items, ...rest } = pageOf(sorted, page);
    return data({
      tasks: items.map((t) => ({
        id: t.id,
        person_id: t.userId,
        name: nameOf(t.user),
        title: t.title,
        note: t.note,
        scope: t.scope.toLowerCase(),
        deadline: t.deadline && toYmd(t.deadline),
        done: isDone(t),
        assigned_at: t.createdAt,
      })),
      ...rest,
    });
  },
});

const getAttendance = defineTool({
  name: "get_monday_attendance",
  title: "Monday meeting attendance",
  description:
    "Admins only. How each lead of a full department, the only ones expected there, was marked for this week's Monday meeting and fined for it, and their marks at the latest 8 meetings. A null status is somebody not marked.",
  group: "admin",
  kind: "read",
  input: z.object({ ...paging(100, 50) }).strict(),
  available: admins,
  run: async (_ctx, page) => {
    const [team, meeting, recent] = await Promise.all([
      adminTeam(),
      thisMondayMeeting(),
      recentMondayMeetings(),
    ]);
    const marks = new Map(
      meeting?.attendances.map((a) => [a.userId, a.status]),
    );
    const fines = new Map(meeting?.penalties.map((p) => [p.userId, p.amount]));
    const { items, ...rest } = pageOf(
      team.filter((u) => isExpectedLead(u.memberships)),
      page,
    );
    return data({
      meeting_at: currentMeetingSlot(),
      leads: items.map((u) => ({
        person_id: u.id,
        name: nameOf(u),
        status: marks.get(u.id)?.toLowerCase() ?? null,
        fine_usd: fines.get(u.id) ?? null,
        latest_meetings: recent.map((m) => ({
          day: toYmd(m.scheduledAt),
          status:
            m.attendances
              .find((a) => a.userId === u.id)
              ?.status.toLowerCase() ?? null,
        })),
      })),
      ...rest,
    });
  },
});

/** Every fine somebody has from the Monday meetings, to see what marking them did. */
const meetingFines = (userId: string) =>
  prisma.penalty.findMany({
    where: { userId, type: { in: ["MEETING_SKIPPED", "MEETING_LATE"] } },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      type: true,
      amount: true,
      meeting: { select: { scheduledAt: true } },
    },
  });

type MeetingFine = Awaited<ReturnType<typeof meetingFines>>[number];

function whatChanged(before: MeetingFine[], after: MeetingFine[]): string[] {
  const at = (p: MeetingFine) =>
    p.meeting
      ? `the ${formatYmd(toYmd(p.meeting.scheduledAt))} meeting`
      : "a meeting";
  const was = new Map(before.map((p) => [p.id, p]));
  const is = new Set(after.map((p) => p.id));
  return [
    ...after.flatMap((p) => {
      const old = was.get(p.id);
      if (!old)
        return [
          `Fined ${formatMoney(p.amount)} for ${at(p)}; they were notified.`,
        ];
      return old.amount === p.amount && old.type === p.type
        ? []
        : [
            `The fine for ${at(p)} went from ${formatMoney(old.amount)} to ${formatMoney(p.amount)}; they were not told.`,
          ];
    }),
    ...before
      .filter((p) => !is.has(p.id))
      .map(
        (p) =>
          `The ${formatMoney(p.amount)} fine for ${at(p)} was taken off; they were not told.`,
      ),
  ];
}

const markAttendance = defineTool({
  name: "set_attendance",
  title: "Mark Monday attendance",
  description:
    "Admins only. Marks a lead for this week's Monday meeting, not an earlier one. skipped fines them $40, plus $20 for each one skipped in a row before it; late fines them $20; they are notified. attended and excused are free. Marking again corrects it: an unpaid fine is changed or taken off without telling them, one with money paid on it stays.",
  group: "admin",
  keywords: "mark who came to Monday meeting absent late",
  kind: "destructive",
  idempotent: true,
  input: z
    .object({
      person_id: id("Which lead, from get_monday_attendance."),
      status: z
        .enum(["attended", "late", "skipped", "excused"])
        .describe("How to mark them."),
    })
    .strict(),
  available: admins,
  // One meeting for everybody marked, and the fine is this person's money.
  run: ({ user }, { person_id, status }) =>
    aloneAll(user.id, ["attendance", moneyOf(person_id)], async () => {
      const [person] = await adminTeam(person_id);
      if (!person) return refused(NOT_FOUND, "person_id");
      const who = nameOf(person);
      if (!isExpectedLead(person.memberships))
        return refused(
          `${who} doesn't lead a full department, so nobody expects them at the Monday meeting and they can't be marked or fined for it.`,
          "person_id",
        );
      const wanted = status.toUpperCase() as AttendanceStatus;
      const day = formatYmd(toYmd(currentMeetingSlot()));
      const marked = (await thisMondayMeeting())?.attendances.find(
        (a) => a.userId === person_id,
      );
      if (marked?.status === wanted)
        return done(
          `${who} is marked ${status} for ${day} already. Nothing was changed.`,
        );
      const before = await meetingFines(person_id);
      return fromThrowing(() => setAttendance(person_id, wanted), {
        refusals: ["Not authorized", "Invalid status"],
        worked: async () => {
          const changes = whatChanged(before, await meetingFines(person_id));
          return done(
            [
              `Marked ${who} ${status} for the ${day} meeting.`,
              ...(changes.length > 0 ? changes : ["No fine changed."]),
            ].join(" "),
          );
        },
      });
    }),
});

const moveWeek = defineTool({
  name: "move_user_week_to_current",
  title: "Put someone's week right",
  description:
    "Admins only. Puts somebody whose dashboard is on a later or earlier week than the team's (see admin_list_people) back on the current one, with their goals. If they closed this week early it is opened again: new or further-along goals of the later week move into it and the rest of that week is deleted. A week moved forward has to be submitted again. They are not told; no undo.",
  group: "admin",
  kind: "destructive",
  idempotent: true,
  input: z.object({ person_id: id("Who, from admin_list_people.") }).strict(),
  available: admins,
  run: ({ user }, { person_id }) =>
    alone(user.id, listOf(person_id), async () => {
      const [person] = await adminTeam(person_id);
      if (!person) return refused(NOT_FOUND, "person_id");
      const who = nameOf(person);
      // The page has its button only on these rows.
      const { ahead, behind } = thisCycleWeek(person, currentSubmissionCycle());
      const off = ahead ?? behind;
      if (!off)
        return done(
          `${who} isn't on a later or an earlier week than the team, so there is nothing to put right. Nothing was changed.`,
        );
      const goals = () =>
        prisma.goal.findMany({
          where: { week: { userId: person_id } },
          select: { id: true, title: true },
        });
      const before = await goals();
      return fromThrowing(() => moveUserWeekToCurrent(person_id), {
        refusals: ["Not authorized", "That user has no current week."],
        worked: async () => {
          const [live, after] = await Promise.all([
            prisma.week.findFirst({
              where: { userId: person_id, isCurrent: true },
              orderBy: { startDate: "desc" },
              select: {
                startDate: true,
                endDate: true,
                submittedAt: true,
                _count: { select: { goals: true } },
              },
            }),
            goals(),
          ]);
          if (live && toYmd(live.startDate) === toYmd(off.startDate))
            return done(
              `${who} was on that week already. Nothing was changed.`,
            );
          const kept = new Set(after.map((g) => g.id));
          const gone = before.filter((g) => !kept.has(g.id));
          return done(
            `Moved ${who} from the week of ${toYmd(off.startDate)} to the week of ${live ? toYmd(live.startDate) : "now"}.${
              gone.length > 0
                ? ` ${gone.length} ${gone.length === 1 ? "goal" : "goals"} of the later week went with it, because this week already has ${gone.length === 1 ? "it" : "them"} as far along or further.`
                : " No goal was deleted."
            }`,
            live && {
              week_from: toYmd(live.startDate),
              week_to: toYmd(live.endDate),
              submitted: live.submittedAt !== null,
              goals: live._count.goals,
              deleted_goals: gone.slice(0, 50).map((g) => g.title),
            },
          );
        },
      });
    }),
});

export const admin: AnyTool[] = [
  overview,
  listPeople,
  performanceReport,
  listLogs,
  listAssignedTasks,
  getAttendance,
  markAttendance,
  moveWeek,
];
