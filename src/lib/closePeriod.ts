// Server-only: what closing the current week or month involves, before anybody
// does it. For the dashboard's two "start new" dialogs and the MCP connector's
// tools for the same (lib/mcp/tools/goals.ts). The rules themselves are the
// actions' (startNewWeek, startNewMonth); this is what a person is shown first.

import { weekOpensAt } from "@/lib/lateness";
import { goalPercent, needsCompletionReason } from "@/lib/progress";
import { submissionOffsetHours } from "@/lib/submissionClock";
import { movesToNextWeek, nextWeekBounds, type WeekGoal } from "@/lib/weeks";

export function closingOf(
  period: { endDate: Date; goals: WeekGoal[] },
  { isMonth, email }: { isMonth: boolean; email: string | null | undefined },
  now: Date,
) {
  // When the next week opens: Friday noon of the week before it, on the
  // viewer's own clock. Gates the close button below, and decides which late
  // delegations ride along into the new week (movesToNextWeek, the same rule
  // startNewWeek applies), so the close dialog neither asks a reason for them
  // nor offers to copy them.
  const nextWeek = nextWeekBounds(period.endDate);
  const nextWeekOpens = weekOpensAt(
    nextWeek.start,
    submissionOffsetHours(email),
  );
  const closingGoals = isMonth
    ? period.goals
    : period.goals.filter((g) => !movesToNextWeek(g, nextWeekOpens));

  return {
    nextWeek,
    nextWeekOpens,
    // The next week can't be opened before Friday noon of the week before it, so
    // the close button waits until then instead of letting someone close mid-week
    // and spend the rest of the cycle a week ahead of the team (see weekOpensAt;
    // the same rule is enforced in startNewWeek). Anyone catching up on an
    // overdue week is already past their Friday, so this never blocks them.
    canStartNextWeek: now.getTime() >= nextWeekOpens.getTime(),
    // Every goal below 100% at close needs a reflection reason — including ones
    // marked complete at a partial rate, not just unfinished ones.
    incompleteGoals: closingGoals
      .filter((g) => needsCompletionReason(g))
      .map((g) => ({ id: g.id, title: g.title, percent: goalPercent(g) })),
    // Candidates to carry into the new week — every current goal, with unfinished
    // ones pre-checked in the Start-new-week dialog.
    carryGoals: closingGoals.map((g) => {
      const percent = goalPercent(g);
      return { id: g.id, title: g.title, percent, done: percent === 100 };
    }),
  };
}
