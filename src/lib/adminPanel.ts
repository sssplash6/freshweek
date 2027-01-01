// Server-only: what the admin panel (/admin) is made of, for the page and for
// the MCP connector (lib/mcp/tools/admin.ts), so both read the same rows and
// put the same person on the same week. None of it asks who is asking: the page
// and the tools do, first.

import { isCompanyEmail } from "@/lib/company";
import { reconcileDailyReportFines } from "@/lib/dailyReportFines";
import type { SubmissionCycle } from "@/lib/lateness";
import { currentMeetingSlot } from "@/lib/meetings";
import { prisma } from "@/lib/prisma";
import { reconcileSubmissionFines } from "@/lib/submissionFines";
import { isExpectedLead } from "@/lib/team";
import { cycleWeeks } from "@/lib/weeks";

/**
 * Sweep the team's weekly submission and daily-report fines up to date before
 * reading, so the admin view (and everyone's fines) reflect the deadline the
 * moment it's opened. Idempotent and best-effort.
 */
export async function sweepTeamFines(): Promise<void> {
  await reconcileSubmissionFines().catch(() => {});
  await reconcileDailyReportFines().catch(() => {});
}

/* ----- People ----- */

// The goal fields every period list needs — enough for goalPercent/weekPercent
// and the expandable goal rows. Shared by the week and month selects.
const goalSelect = {
  orderBy: { position: "asc" },
  select: {
    id: true,
    title: true,
    completedAt: true,
    deadline: true,
    manualPercent: true,
    incompleteReason: true,
    subtasks: {
      orderBy: { position: "asc" },
      select: { title: true, isDone: true },
    },
  },
} as const;

/** Everybody, by name, or one person. */
export function adminTeam(userId?: string) {
  return prisma.user.findMany({
    where: { id: userId },
    orderBy: [{ name: "asc" }, { email: "asc" }],
    select: {
      id: true,
      name: true,
      email: true,
      memberships: {
        select: {
          role: true,
          department: { select: { name: true, mini: true } },
        },
      },
      avatar: true,
      // The most recent weeks, newest first — enough to pick out the current
      // and previous cycle weeks even when someone has reported ahead.
      weeks: {
        orderBy: { startDate: "desc" },
        take: 4,
        select: {
          startDate: true,
          endDate: true,
          isCurrent: true,
          submittedLate: true,
          submittedAt: true,
          goals: goalSelect,
        },
      },
      // Months are created lazily, so a user may have no current month — they
      // render as "no goals" on the This month tab.
      months: {
        where: { isCurrent: true },
        select: {
          startDate: true,
          submittedAt: true,
          goals: goalSelect,
        },
      },
      // Only fines that are still open — the per-user total and list here
      // mean "what they still owe", so a part-paid fine counts for its
      // remainder. Settled fines live in the /penalties ledger.
      penalties: {
        where: { paidAt: null },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          type: true,
          amount: true,
          paidAmount: true,
          note: true,
          createdAt: true,
        },
      },
      bonuses: {
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          amount: true,
          note: true,
          createdAt: true,
          // Set once a pay request paid it out — the row is then a record of
          // money that moved, so the corrections lock (see editBonus).
          payrollSubmissionId: true,
        },
      },
    },
  });
}

/**
 * Who AI access can be turned on for: everybody the site is open to. And anybody
 * who has it, whatever became of them since, so that a switch left on is never
 * one that no admin can see.
 */
export async function aiAccessTeam() {
  const people = await prisma.user.findMany({
    orderBy: [{ name: "asc" }, { email: "asc" }],
    select: {
      id: true,
      name: true,
      email: true,
      avatar: true,
      approvedAt: true,
      aiAccess: true,
    },
  });
  return people.filter(
    (one) =>
      one.approvedAt !== null || isCompanyEmail(one.email) || one.aiAccess,
  );
}

export type AiPerson = Awaited<ReturnType<typeof aiAccessTeam>>[number];

export type AdminTeamRow = Awaited<ReturnType<typeof adminTeam>>[number];
export type PeriodGoal = AdminTeamRow["weeks"][number]["goals"][number];

// The week split is anchored to the Sunday deadline (currentSubmissionCycle):
// weeks starting on/after it are "current"; earlier ones are "previous".
// Comparing against the deadline instant (not the Monday) keeps this robust to
// how week bounds are stored. lib/weeks.ts cycleWeeks has the tie-breaks; the
// goals PDF uses the same call.

/** Someone's week of this cycle: the one people must have goals in for now. */
export function thisCycleWeek(u: AdminTeamRow, cycle: SubmissionCycle) {
  const week = cycleWeeks(u.weeks, cycle.submissionDeadline).current;
  // Someone who reports ahead has already closed this cycle's week and moved
  // on to a later one — the week their own dashboard shows. The week's goals
  // are then the closed week's outcome (completion rates and reflection
  // reasons included), not live progress, so whoever shows them has to say so.
  const live = u.weeks.find((w) => w.isCurrent);
  const ahead =
    live && week && live.startDate.getTime() > week.startDate.getTime()
      ? live
      : null;
  // The mirror case: their live week is still one from before this cycle —
  // they never closed it, so their dashboard is stuck on it.
  const behind =
    live && live.startDate.getTime() < cycle.submissionDeadline.getTime()
      ? live
      : null;
  return {
    week,
    // Members owe no deadline, so nothing of theirs reads as late.
    late: isExpectedLead(u.memberships) && (week?.submittedLate ?? false),
    ahead,
    behind,
  };
}

/**
 * The week that just wrapped. "Didn't close" = they never started the next week
 * (no current-cycle week), so they're stuck on it.
 */
export function lastCycleWeek(u: AdminTeamRow, cycle: SubmissionCycle) {
  const { current, previous: week } = cycleWeeks(
    u.weeks,
    cycle.submissionDeadline,
  );
  const lead = isExpectedLead(u.memberships);
  return {
    week,
    late: lead && (week?.submittedLate ?? false),
    // "Didn't close" is a broken expectation, so it's a lead-only flag too.
    notClosed: lead && week != null && current == null,
  };
}

/** Aggregate stats of one period. "Active" = has at least one goal in it. */
export function periodStats(
  list: { goalCount: number; completedCount: number; percent: number }[],
) {
  const active = list.filter((u) => u.goalCount > 0);
  return {
    activeCount: active.length,
    totalGoals: list.reduce((s, u) => s + u.goalCount, 0),
    totalCompleted: list.reduce((s, u) => s + u.completedCount, 0),
    avg: active.length
      ? Math.round(active.reduce((s, u) => s + u.percent, 0) / active.length)
      : 0,
  };
}

/**
 * Outstanding fines across everyone, uncapped — settled fines are excluded and
 * part-paid ones count for their remainder, so this tracks what the team still
 * owes. The paid side lives on /penalties.
 */
export async function outstandingFines(): Promise<number> {
  const open = await prisma.penalty.findMany({
    where: { paidAt: null },
    select: { amount: true, paidAmount: true },
  });
  return open.reduce((s, p) => s + (p.amount - p.paidAmount), 0);
}

/** Everything assigned to anybody, or to one person, for the tracking list. */
export function adminAssignedTasks(userId?: string) {
  return prisma.assignedTask.findMany({
    where: { userId },
    orderBy: [{ completedAt: "asc" }, { createdAt: "desc" }],
    select: {
      id: true,
      userId: true,
      title: true,
      note: true,
      scope: true,
      deadline: true,
      completedAt: true,
      createdAt: true,
      user: { select: { name: true, email: true } },
    },
  });
}

/* ----- The Monday meeting ----- */

/** This week's meeting: who was marked what, and who was fined for it. */
export function thisMondayMeeting() {
  return prisma.meeting.findUnique({
    where: { scheduledAt: currentMeetingSlot() },
    select: {
      id: true,
      attendances: { select: { userId: true, status: true } },
      penalties: {
        where: { type: { in: ["MEETING_SKIPPED", "MEETING_LATE"] } },
        select: { userId: true, amount: true },
      },
    },
  });
}

/** The last several Monday meetings, newest first. */
export function recentMondayMeetings() {
  return prisma.meeting.findMany({
    orderBy: { scheduledAt: "desc" },
    take: 8,
    select: {
      scheduledAt: true,
      attendances: { select: { userId: true, status: true } },
    },
  });
}

/* ----- Logs ----- */

const who = { select: { name: true, email: true } } as const;

export function recentFeedback() {
  return prisma.feedback.findMany({
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { id: true, message: true, userEmail: true, createdAt: true },
  });
}

export function recentLateWeeks() {
  return prisma.week.findMany({
    // Only leads owe the deadline; a member's historical Late flag (from
    // before roles existed) shouldn't keep them on this list, and neither
    // should a mini department's head, who owes no deadline at all.
    where: {
      submittedLate: true,
      user: {
        memberships: {
          some: { role: "LEAD", department: { mini: false } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 25,
    select: {
      id: true,
      startDate: true,
      endDate: true,
      createdAt: true,
      user: who,
    },
  });
}

export function recentFines() {
  return prisma.penalty.findMany({
    orderBy: { createdAt: "desc" },
    take: 30,
    select: {
      id: true,
      type: true,
      amount: true,
      note: true,
      createdAt: true,
      user: who,
    },
  });
}

export function recentBonuses() {
  return prisma.bonus.findMany({
    orderBy: { createdAt: "desc" },
    take: 30,
    select: {
      id: true,
      amount: true,
      note: true,
      createdAt: true,
      payrollSubmissionId: true,
      user: who,
    },
  });
}

/* ----- Performance ----- */

/**
 * Full per-user history for the Performance tab — every week and month with
 * goals, plus attendance, fines, bonuses, assigned tasks and the daily focus
 * list. Heavy, so only loaded when it is actually asked for; the three ranges
 * (previous week / current week / all time) are then derived from it in one pass
 * by buildPerformance (lib/performance.ts).
 */
export function performanceHistory() {
  return prisma.user.findMany({
    orderBy: [{ name: "asc" }, { email: "asc" }],
    select: {
      id: true,
      name: true,
      email: true,
      memberships: {
        select: {
          role: true,
          department: { select: { name: true, mini: true } },
        },
      },
      avatar: true,
      createdAt: true,
      weeks: {
        select: {
          id: true,
          startDate: true,
          endDate: true,
          submittedLate: true,
          submittedAt: true,
          goals: {
            select: {
              completedAt: true,
              manualPercent: true,
              deadline: true,
              priority: true,
              incompleteReason: true,
              subtasks: { select: { isDone: true } },
              // Delegation counts: goals handed to someone else, and goals
              // that arrived from a teammate.
              sharesOut: { select: { id: true } },
              shareIn: { select: { id: true } },
            },
          },
        },
      },
      months: {
        select: {
          startDate: true,
          endDate: true,
          submittedAt: true,
          goals: {
            select: {
              completedAt: true,
              manualPercent: true,
              subtasks: { select: { isDone: true } },
            },
          },
        },
      },
      attendances: {
        select: { status: true, meeting: { select: { scheduledAt: true } } },
      },
      penalties: {
        select: {
          type: true,
          amount: true,
          paidAmount: true,
          weekId: true,
          createdAt: true,
          paidAt: true,
        },
      },
      bonuses: { select: { amount: true, createdAt: true } },
      assignedTasks: {
        select: { deadline: true, completedAt: true, createdAt: true },
      },
      dayTasks: { select: { date: true, isDone: true } },
    },
  });
}
