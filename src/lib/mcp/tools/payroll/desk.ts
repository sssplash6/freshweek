import type { ToolContext } from "@/lib/mcp/context";
import { NOT_FOUND, refused, type ToolResult } from "@/lib/mcp/define";
import {
  CLOSED,
  isOpen,
  requestById,
  type PayRequest,
} from "@/lib/mcp/tools/payroll/shared";
import { adjustmentDeciders, openForAdjustment } from "@/lib/hoursAdjust";
import { expireLapsedSubmissions, isPayrollAdmin } from "@/lib/payroll";
import { AWAITING, COUNTABLE } from "@/lib/payrollPanel";
import { anyPartPaid } from "@/lib/payrollParts";
import { approvable, settleable, teamRow, undoable } from "@/lib/payrollTeam";
import { prisma } from "@/lib/prisma";

/** Who works on other people's requests, and which moves on one are theirs, as the pages draw their buttons. */

/** Whose requests this person handles as a lead, their own not counted. */
export async function teamOf({ user, facts }: ToolContext) {
  const scope = new Set(await facts.approvesPayOf());
  scope.delete(user.id);
  return scope;
}

export const leads = async ({ facts }: ToolContext) =>
  (await facts.approvesPayOf()).size > 0;

export const paysOrLeads = async (ctx: ToolContext) =>
  ctx.facts.isFinance || (await teamOf(ctx)).size > 0;

/** Recording what a payment came to is wider than paying: payroll's admins may too. */
export const recordsFigures = ({ user, facts }: ToolContext) =>
  facts.isFinance || isPayrollAdmin(user.email);

/** This person's own way of standing to a request as a lead, or null when it isn't on their desk. */
export async function asLead({ user, facts }: ToolContext, s: PayRequest) {
  if (!(await facts.approvesPayOf()).has(s.user.id)) return null;
  return teamRow(s, user.id, await facts.leadsWithPowers());
}

/** The request behind `id` when `may` says it is this person's to handle, or the one answer for the rest. */
export async function requestFor(
  ctx: ToolContext,
  id: string,
  may: (filerId: string) => boolean | Promise<boolean>,
): Promise<PayRequest | ToolResult> {
  if (!isOpen(ctx)) return refused(CLOSED);
  await expireLapsedSubmissions();
  const found = await prisma.payrollSubmission.findFirst({
    where: { id, status: { not: "DRAFT" } },
    select: { userId: true },
  });
  if (!found || !(await may(found.userId)))
    return refused(NOT_FOUND, "request_id");
  return (await requestById(id)) ?? refused(NOT_FOUND, "request_id");
}

export const isRefusal = (one: PayRequest | ToolResult): one is ToolResult =>
  "content" in one;

/** Paid by finance whether or not the lead has approved. */
export const payableByFinance = (s: Pick<PayRequest, "status">) =>
  AWAITING.includes(s.status) || s.status === "WITH_LEAD";

/** The change to an hours salary that waits for this person, if one does. */
export async function changeToDecide({ user }: ToolContext, s: PayRequest) {
  const pending = s.hoursAdjustments.find((one) => one.status === "PENDING");
  if (!pending || s.user.id === user.id) return null;
  const deciders = await adjustmentDeciders(prisma, {
    userId: s.user.id,
    parts: s.parts,
  });
  return openForAdjustment(s.status, deciders) && deciders.ids.includes(user.id)
    ? pending
    : null;
}

/** The names of the tools that would do something to this request for this person now. */
export async function movesOn(
  ctx: ToolContext,
  s: PayRequest,
): Promise<string[]> {
  if (!isOpen(ctx)) return [];
  const { user, facts } = ctx;
  const row = await asLead(ctx, s);
  const finance = facts.isFinance && payableByFinance(s);
  const moves: [string, boolean][] = [
    ["decide_hours_change", (await changeToDecide(ctx, s)) !== null],
    ["approve_pay_request", row !== null && approvable(row)],
    ["send_back_pay_request", row !== null && approvable(row)],
    ["confirm_payments", finance || (row !== null && settleable(row, user.id))],
    ["decline_pay_request", finance && !anyPartPaid(s.parts)],
    ["edit_pay_request_figures", finance && !anyPartPaid(s.parts)],
    ["undo_payment", row !== null && undoable(row, user.id)],
    [
      "record_payout_figures",
      recordsFigures(ctx) && COUNTABLE.includes(s.status),
    ],
  ];
  return moves.filter(([, can]) => can).map(([name]) => name);
}
