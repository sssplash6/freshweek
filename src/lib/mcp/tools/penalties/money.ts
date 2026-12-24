import { tashkentTodayYmd } from "@/lib/dailyReportTypes";
import { periodBoundsFor } from "@/lib/payroll";
import { PAYROLL_HELD_OPEN, payrollPeriodLabel } from "@/lib/payrollTypes";
import { formatMoney, PENALTY_LABEL, type PenaltyType } from "@/lib/penalties";

/** Words and figures the fine and bonus tools share. */

/**
 * What a person's fines, bonuses and pay requests are changed under, one tool
 * call at a time (`alone` in turns.ts): settling, undoing and paying all read the
 * same balances, and two people may be at it at once.
 */
export const moneyOf = (personId: string): string => `money:${personId}`;

/** "$40 USD": every amount here is whole US dollars. */
export const usd = (amount: number): string => `${formatMoney(amount)} USD`;

/** The day it was in Tashkent, YYYY-MM-DD. */
export const dayOf = (at: Date): string => tashkentTodayYmd(at);

/** The month pay requests are filed for now. */
function payMonth(now = new Date()): string {
  const { year, month } = PAYROLL_HELD_OPEN ?? periodBoundsFor(now);
  return payrollPeriodLabel(year, month);
}

/**
 * Where a fine or bonus given now ends up. Neither belongs to a month: a pay
 * request takes in whatever is open when it is filed. Which months somebody has
 * filed is payroll's to tell and not every admin reads payroll, so the sentence
 * covers both cases.
 */
export const landsIn = (): string =>
  `It goes on their pay request for ${payMonth()}, or on the next one if that month is already filed.`;

/** The same for a bonus that may be on a filed request already. */
export const staysOn = (): string =>
  `It is paid with their pay request for ${payMonth()} or the one after; a request already filed with the old amount has to be sent back and filed again.`;

export const fineRow = (fine: {
  id: string;
  type: PenaltyType;
  at: Date;
  amount: number;
  paidAmount: number;
  note: string | null;
}) => ({
  id: fine.id,
  reason: PENALTY_LABEL[fine.type],
  note: fine.note,
  date: dayOf(fine.at),
  fine_usd: fine.amount,
  paid_usd: fine.paidAmount,
  owed_usd: fine.amount - fine.paidAmount,
});
