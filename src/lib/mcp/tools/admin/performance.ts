import * as z from "zod";

import { performanceHistory, sweepTeamFines } from "@/lib/adminPanel";
import {
  data,
  defineTool,
  id,
  NOT_FOUND,
  pageOf,
  paging,
  refused,
} from "@/lib/mcp/define";
import { PENALTY_LABEL, type PenaltyType } from "@/lib/penalties";
import {
  buildPerformance,
  type DepartmentPerformance,
  type EmployeePerformance,
  type RangeReport,
} from "@/lib/performance";

/** The admin panel's Performance tab: the team, a department's card or a person's. */

const personLine = (e: EmployeePerformance) => ({
  person_id: e.id,
  name: e.name,
  department: e.department,
  lead: e.lead,
  rank: e.rank,
  score: e.score,
  completion_percent: e.parts.completion,
  meetings_percent: e.parts.attendance,
  on_time_percent: e.parts.onTime,
  bonuses_usd: e.money.bonusTotal,
  fines_usd: e.money.fineTotal,
});

const personCard = (e: EmployeePerformance) => ({
  ...personLine(e),
  email: e.email,
  owes_weekly_submission: e.expectedLead,
  rank_in_department: e.deptRank,
  weeks_on_the_team: e.tenureWeeks,
  weekly_goals: {
    weeks: e.goals.weeksTracked,
    percent: e.goals.avgPercent,
    week_still_running: e.goals.live,
    set: e.goals.set,
    done: e.goals.done,
    subtasks_set: e.goals.subtasksTotal,
    subtasks_done: e.goals.subtasksDone,
    by_priority: Object.fromEntries(
      Object.entries(e.goals.byPriority).map(([priority, slot]) => [
        priority.toLowerCase(),
        slot,
      ]),
    ),
    with_deadline: e.goals.withDeadline,
    met_deadline: e.goals.metDeadline,
    unfinished: e.goals.needsReflection,
    unfinished_with_a_reason: e.goals.reflected,
    best_week: e.goals.best,
    weakest_week: e.goals.worst,
    shared_with_others: e.delegation.sharedOut,
    received_from_others: e.delegation.received,
  },
  monthly_goals: {
    months: e.months.tracked,
    percent: e.months.avgPercent,
    set: e.months.set,
    done: e.months.done,
  },
  weekly_submissions: {
    owed: e.reporting.expected,
    on_time: e.reporting.onTime,
    late: e.reporting.late,
    missed: e.reporting.missed,
    average_hours_before_deadline: e.reporting.avgLeadHours,
  },
  monday_meetings: {
    attended: e.meetings.attended,
    late: e.meetings.late,
    skipped: e.meetings.skipped,
    excused: e.meetings.excused,
    latest_first: e.meetings.recent.map((m) => ({
      day: m.label,
      status: m.status.toLowerCase(),
    })),
  },
  assigned_tasks: {
    total: e.tasks.total,
    done: e.tasks.done,
    done_on_time: e.tasks.onTime,
    overdue: e.tasks.overdue,
  },
  daily_focus: {
    total: e.dayTasks.total,
    done: e.dayTasks.done,
    days: e.dayTasks.days,
  },
  money: {
    net_usd: e.money.net,
    fines_still_owed_usd: e.money.outstanding,
    fines_by_kind_usd: Object.fromEntries(
      (Object.keys(e.money.byType) as PenaltyType[])
        .filter((type) => e.money.byType[type] > 0)
        .map((type) => [PENALTY_LABEL[type], e.money.byType[type]]),
    ),
  },
  weeks: e.trend,
});

const departmentLineOf = (d: DepartmentPerformance) => ({
  name: d.name,
  people: d.headcount,
  score: d.avgScore,
  completion_percent: d.avgCompletion,
  meetings_percent: d.attendanceRate,
  on_time_percent: d.onTimeRate,
  bonuses_usd: d.money.bonusTotal,
  fines_usd: d.money.fineTotal,
});

const departmentCard = (d: DepartmentPerformance) => ({
  ...departmentLineOf(d),
  people_scored: d.scored,
  goals_set: d.goalsSet,
  goals_done: d.goalsDone,
  subtasks_set: d.subtasksTotal,
  subtasks_done: d.subtasksDone,
  weekly_submissions: {
    owed: d.reporting.expected,
    on_time: d.reporting.onTime,
    late: d.reporting.late,
    missed: d.reporting.missed,
  },
  monday_meetings: {
    attended: d.meetings.attended,
    late: d.meetings.late,
    skipped: d.meetings.skipped,
    excused: d.meetings.excused,
  },
  assigned_tasks: {
    total: d.tasks.total,
    done: d.tasks.done,
    overdue: d.tasks.overdue,
  },
  daily_focus: { total: d.dayTasks.total, done: d.dayTasks.done },
  net_usd: d.money.net,
  fines_still_owed_usd: d.money.outstanding,
  // The page's chart goes back as far.
  completion_by_week: d.trend.slice(-12),
  team_by_score: d.people.map((p) => ({
    person_id: p.id,
    name: p.name,
    score: p.score,
    completion_percent: p.completion,
  })),
});

const teamLine = ({ team: t }: RangeReport) => ({
  people: t.headcount,
  people_scored: t.scored,
  score: t.avgScore,
  completion_percent: t.avgCompletion,
  meetings_percent: t.attendanceRate,
  on_time_percent: t.onTimeRate,
  goals_set: t.goalsSet,
  goals_done: t.goalsDone,
  assigned_tasks_total: t.tasksTotal,
  assigned_tasks_done: t.tasksDone,
  bonuses_usd: t.bonusTotal,
  fines_usd: t.fineTotal,
  fines_still_owed_usd: t.outstanding,
});

const RANGE = {
  current_week: "current",
  previous_week: "previous",
  all_time: "all",
} as const;

export const performanceReport = defineTool({
  name: "admin_performance_report",
  title: "Performance report",
  description:
    "Admins only. Scores out of 100 for the team, each department and everybody, best first: half goal completion, a quarter Monday meetings, a quarter submitting on time; null is no goals to go by. person_id or department gives that one's full card instead. Late fines are brought up to date first, as when the admin page is opened, which can fine someone.",
  group: "admin",
  keywords: "best performer ranking kpi",
  kind: "read",
  input: z
    .object({
      range: z
        .enum(["current_week", "previous_week", "all_time"])
        .default("current_week")
        .describe("The time it covers."),
      person_id: id("Only this person's card.").optional(),
      department: z
        .string()
        .trim()
        .max(60)
        .optional()
        .describe("Only this department's card, by its name in this report."),
      ...paging(100, 50),
    })
    .strict(),
  available: ({ facts }) => facts.isAdmin,
  run: async (_ctx, { range, person_id, department, ...page }) => {
    await sweepTeamFines();
    const report = buildPerformance(await performanceHistory())[RANGE[range]];
    const about = { range, covers: report.window };

    if (person_id) {
      const person = report.employees.find((e) => e.id === person_id);
      if (!person) return refused(NOT_FOUND, "person_id");
      return data({
        ...about,
        person: personCard(person),
        team: teamLine(report),
      });
    }
    if (department) {
      const found = report.departments.find(
        (d) => d.name.toLowerCase() === department.toLowerCase(),
      );
      if (!found)
        return refused(
          "There's no such department in the report. Call this without it to see their names.",
          "department",
        );
      return data({
        ...about,
        department: departmentCard(found),
        team: teamLine(report),
      });
    }
    const { items, ...rest } = pageOf(report.employees, page);
    return data({
      ...about,
      team: teamLine(report),
      completion_by_week: report.trend.slice(-12),
      departments: report.departments.map(departmentLineOf),
      people: items.map(personLine),
      ...rest,
    });
  },
});
