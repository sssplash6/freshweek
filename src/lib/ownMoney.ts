// Server-only: a person's own fines and bonuses, as their dashboard shows them.
// Every function takes the id of the person whose money it is and asks nobody's
// permission: callers pass the signed-in person's own.

import { prisma } from "@/lib/prisma";
import { formatDateTimeTz } from "@/lib/dates";
import { PENALTY_LABEL } from "@/lib/penalties";

export function ownPenalties(userId: string) {
  return prisma.penalty.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      type: true,
      amount: true,
      paidAmount: true,
      note: true,
      createdAt: true,
      paidAt: true,
      meeting: { select: { scheduledAt: true } },
    },
  });
}

export function ownBonuses(userId: string) {
  return prisma.bonus.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: { id: true, amount: true, note: true, createdAt: true },
  });
}

/**
 * The user's own fines. Only what's *still owed* drives the money block —
 * a fine drops out once it's fully settled (cut from salary), and one that's
 * been part-paid counts for the remainder only, so the figure is always what
 * they'd actually pay today. Everything settled to date, whole fines and part
 * payments alike, is summed separately as a quiet "paid" note. This week's
 * outstanding fines are broken out front-and-centre, on both views.
 * A fine's "date" is the meeting it relates to (for skips) or when it was
 * recorded (late submissions / manual fines).
 */
export function finesView(
  penalties: Awaited<ReturnType<typeof ownPenalties>>,
  weekWindow: { start: Date; end: Date },
) {
  const activePenalties = penalties.filter((p) => p.paidAt == null);
  const outstandingTotal = activePenalties.reduce(
    (s, p) => s + (p.amount - p.paidAmount),
    0,
  );
  const paidTotal = penalties.reduce((s, p) => s + p.paidAmount, 0);
  const weekStartMs = weekWindow.start.getTime();
  const weekEndMs = weekWindow.end.getTime();
  const penaltyDate = (p: (typeof penalties)[number]) =>
    p.meeting?.scheduledAt ?? p.createdAt;
  const toRow = (p: (typeof penalties)[number]) => ({
    id: p.id,
    label: PENALTY_LABEL[p.type],
    // What's left on it, with the original amount alongside so a part payment
    // is visible rather than looking like the fine was quietly reduced.
    amount: p.amount - p.paidAmount,
    fullAmount: p.amount,
    paidAmount: p.paidAmount,
    note: p.note,
    at: penaltyDate(p),
    dateLabel: formatDateTimeTz(penaltyDate(p)),
  });
  const inThisWeek = (p: (typeof penalties)[number]) => {
    const d = penaltyDate(p).getTime();
    return d >= weekStartMs && d <= weekEndMs;
  };
  const weekPenalties = activePenalties.filter(inThisWeek).map(toRow);
  // Earlier outstanding fines are itemised too (not just summed) so the reason
  // for every unpaid fine stays visible, not only this week's.
  const earlierPenalties = activePenalties
    .filter((p) => !inThisWeek(p))
    .map(toRow);
  const weekPenaltyTotal = weekPenalties.reduce((s, p) => s + p.amount, 0);
  return {
    outstandingTotal,
    paidTotal,
    weekPenalties,
    earlierPenalties,
    weekPenaltyTotal,
  };
}
