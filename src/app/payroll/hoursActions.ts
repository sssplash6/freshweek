"use server";

// Asking for, and deciding, a change to an hours-based salary. The rules are in
// lib/hoursAdjust.ts; these own authorization, the write and who is told.

import { revalidatePath } from "next/cache";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { formatMoney } from "@/lib/penalties";
import { notify } from "@/lib/notifications";
import { applyTransition, ensureCurrentPeriod } from "@/lib/payroll";
import { hoursSourceFor } from "@/lib/hoursBilling";
import { lockSubmission, partAmount } from "@/lib/payrollParts";
import { regenerateInvoicePdf } from "@/lib/payrollInvoice";
import {
  computeNet,
  isPayrollOpenFor,
  MAX_PAYROLL_AMOUNT,
  payrollPeriodLabel,
} from "@/lib/payrollTypes";
import {
  adjustmentDeciders,
  openForAdjustment,
  parseAdjustmentAmount,
  pendingAdjustment,
  signedMoney,
} from "@/lib/hoursAdjust";

export type HoursActionResult = { ok: true } | { ok: false; error: string };
const fail = (error: string): HoursActionResult => ({ ok: false, error });

/** An expected refusal thrown from inside a transaction. */
class Refusal extends Error {}

function revalidate() {
  revalidatePath("/payroll");
  revalidatePath("/payroll/team");
  revalidatePath("/payroll/panel");
}

/**
 * Whether Freshlog answers with this person's hours right now. The filing form
 * asks before it refreshes: a page rendered while Freshlog is down has no
 * hours form on it, and swapping it in would throw away the expenses and
 * receipts already on the open one.
 */
export async function freshlogHoursReady(): Promise<boolean> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) throw new Error("Not authenticated");
  if (!isPayrollOpenFor(session?.user?.email)) return false;
  const me = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, freshlogEmail: true },
  });
  if (!me) return false;
  const period = await ensureCurrentPeriod(prisma, new Date());
  return (await hoursSourceFor(prisma, me, period)).state === "hourly";
}

/**
 * The filer asks for their hours salary to be changed: what is wrong, and
 * optionally the salary they expected. Lands with the lead of the department
 * their hours are paid through, or finance when there is none or it's them.
 */
export async function requestHoursAdjustment(
  submissionId: string,
  input: { note: string; expectedSalary: string },
): Promise<HoursActionResult> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) throw new Error("Not authenticated");
  if (!isPayrollOpenFor(session?.user?.email)) return fail("Payroll is closed right now.");

  const note = input.note.trim().slice(0, 1000);
  if (!note) return fail("Say what's wrong with the hours — your lead reads this.");
  let expectedSalary: number | null = null;
  if (input.expectedSalary.trim()) {
    const n = Number(input.expectedSalary.trim().replace(/^\$/, ""));
    if (!Number.isInteger(n) || n < 0 || n > MAX_PAYROLL_AMOUNT) {
      return fail("Enter the salary you expected in whole dollars, or leave it blank.");
    }
    expectedSalary = n;
  }

  const sub = await prisma.payrollSubmission.findUnique({
    where: { id: submissionId },
    select: {
      id: true,
      userId: true,
      status: true,
      hoursPay: true,
      user: { select: { name: true, email: true } },
      period: { select: { year: true, month: true } },
      parts: { select: { departmentId: true, carriesHours: true } },
    },
  });
  if (!sub || sub.userId !== userId) return fail("That request is no longer available.");
  if (!sub.hoursPay) return fail("This request's salary wasn't filled in from Freshlog hours.");
  const deciders = await adjustmentDeciders(prisma, sub);
  if (!openForAdjustment(sub.status, deciders)) {
    return fail(
      "Your request has already left your lead's desk, so the hours can't be changed now. Ask finance to send it back if something is wrong.",
    );
  }
  const label = payrollPeriodLabel(sub.period.year, sub.period.month);
  const who = sub.user.name ?? sub.user.email ?? "Someone";
  try {
    await prisma.$transaction(async (tx) => {
      await lockSubmission(tx, sub.id);
      const still = await tx.payrollSubmission.findUnique({
        where: { id: sub.id },
        select: { status: true },
      });
      if (!still || !openForAdjustment(still.status, deciders)) {
        throw new Refusal("That request has already moved on — reload to see where it is.");
      }
      if (await pendingAdjustment(tx, sub.id)) {
        throw new Refusal("You've already asked — wait for that answer first.");
      }
      await tx.payrollHoursAdjustment.create({
        data: { submissionId: sub.id, requestedById: userId, note, expectedSalary },
      });
      await applyTransition(tx, {
        submissionId: sub.id,
        from: still.status,
        to: still.status,
        actorId: userId,
        note: `Asked for the hours salary to be changed${expectedSalary !== null ? ` (expected ${formatMoney(expectedSalary)})` : ""}: ${note}`,
      });
      await notify(
        tx,
        deciders.ids,
        "PAYROLL",
        `${who} asks to change the hours salary on their ${label} pay request: “${note}”${
          deciders.finance ? " — there's no other lead to decide it, so it's with finance." : ""
        }`,
      );
    });
  } catch (e) {
    if (e instanceof Refusal) return fail(e.message);
    throw e;
  }
  revalidate();
  return { ok: true };
}

/**
 * Approve (with a signed whole-dollar amount) or decline a change to an hours
 * salary. A reason is required either way: it is printed on the invoice when
 * approved and sent to the filer when declined.
 *
 * An adjustment is a flat amount tied to no Freshlog session, so a session
 * paid this way and ALSO logged in Freshlog later would be billed again by the
 * next request. A raise is therefore only approved when the decider confirms
 * (`notInFreshlog`) that it isn't for a session that is, or will be, in
 * Freshlog — those are logged there and the request resent instead.
 */
export async function decideHoursAdjustment(
  adjustmentId: string,
  input: { approve: boolean; amount: string; note: string; notInFreshlog?: boolean },
): Promise<HoursActionResult> {
  const session = await auth();
  const actorId = session?.user?.id;
  if (!actorId) throw new Error("Not authenticated");
  if (!isPayrollOpenFor(session?.user?.email)) return fail("Payroll is closed right now.");

  const reason = input.note.trim().slice(0, 500);
  if (!reason) {
    return fail(
      input.approve
        ? "Say why — the reason is printed on the invoice."
        : "Say why — the filer is told.",
    );
  }
  const amount = input.approve ? parseAdjustmentAmount(input.amount) : null;
  if (input.approve && amount === null) {
    return fail("Enter the change in whole dollars, like +40 or −15.");
  }

  const adj = await prisma.payrollHoursAdjustment.findUnique({
    where: { id: adjustmentId },
    select: {
      id: true,
      submission: {
        select: {
          id: true,
          userId: true,
          parts: { select: { departmentId: true, carriesHours: true } },
        },
      },
    },
  });
  if (!adj) return fail("That request for a change is no longer there.");
  const sub = adj.submission;
  // Never your own pay; otherwise only who lib/hoursAdjust.ts names.
  const deciders = await adjustmentDeciders(prisma, sub);
  if (sub.userId === actorId || !deciders.ids.includes(actorId)) {
    return fail("That request for a change isn't yours to decide.");
  }
  if (input.approve && amount !== null && amount > 0 && !input.notInFreshlog) {
    return fail(
      "Confirm this raise isn't for a session that is or will be in Freshlog. If it is, decline: they log it in Freshlog and resend the request, or it gets paid twice once it's logged.",
    );
  }

  const me = await prisma.user.findUnique({
    where: { id: actorId },
    select: { name: true, email: true },
  });
  const meName = me?.name ?? me?.email ?? "Their lead";

  try {
    await prisma.$transaction(async (tx) => {
      await lockSubmission(tx, sub.id);
      const s = await tx.payrollSubmission.findUniqueOrThrow({
        where: { id: sub.id },
        select: {
          id: true,
          status: true,
          hoursPay: true,
          hoursSalary: true,
          baseSalary: true,
          bonusesTotal: true,
          finesTotal: true,
          expensesTotalCents: true,
          period: { select: { year: true, month: true } },
          parts: {
            orderBy: { position: "asc" },
            select: { id: true, salary: true, carriesLedger: true, carriesHours: true, paidAt: true },
          },
        },
      });
      const current = await tx.payrollHoursAdjustment.findUnique({
        where: { id: adj.id },
        select: { status: true },
      });
      if (current?.status !== "PENDING") {
        throw new Refusal("That request for a change was already decided — reload.");
      }
      if (!openForAdjustment(s.status, deciders) || !s.hoursPay) {
        throw new Refusal("That pay request has moved on, so its hours can't be changed now — reload.");
      }
      const label = payrollPeriodLabel(s.period.year, s.period.month);

      if (!input.approve) {
        await tx.payrollHoursAdjustment.update({
          where: { id: adj.id },
          data: { status: "DECLINED", decisionNote: reason, decidedById: actorId, decidedAt: new Date() },
        });
        await applyTransition(tx, {
          submissionId: s.id,
          from: s.status,
          to: s.status,
          actorId,
          note: `Change to the hours salary declined by ${meName}: ${reason}`,
        });
        await notify(tx, sub.userId, "PAYROLL", `${meName} declined the change you asked for on your ${label} hours: “${reason}”`);
        return;
      }

      const approvedSoFar =
        (
          await tx.payrollHoursAdjustment.aggregate({
            where: { submissionId: s.id, status: "APPROVED" },
            _sum: { amount: true },
          })
        )._sum.amount ?? 0;
      const hoursTotal = (s.hoursSalary ?? 0) + approvedSoFar + amount!;
      if (hoursTotal < 0) {
        throw new Refusal("That would take the hours salary below zero.");
      }
      if (hoursTotal > MAX_PAYROLL_AMOUNT) throw new Refusal("That amount is too large.");

      const hoursPart = s.parts.find((p) => p.carriesHours) ?? null;
      if (hoursPart?.paidAt) {
        throw new Refusal("The hours part is already paid, so it can't change now.");
      }
      const parts = s.parts.map((p) => (p.carriesHours ? { ...p, salary: hoursTotal } : p));
      const baseSalary = hoursPart ? parts.reduce((sum, p) => sum + p.salary, 0) : hoursTotal;
      const netTotal = computeNet({
        baseSalary,
        bonusesTotal: s.bonusesTotal,
        finesTotal: s.finesTotal,
        expensesTotalCents: s.expensesTotalCents,
      });
      if (netTotal < 0) throw new Refusal("That would take the request below zero.");
      const carrying = parts.find((p) => p.carriesLedger);
      if (carrying && partAmount(carrying, parts, netTotal) < 0) {
        throw new Refusal("That would leave the part carrying the fines below zero.");
      }

      await tx.payrollHoursAdjustment.update({
        where: { id: adj.id },
        data: {
          status: "APPROVED",
          amount,
          decisionNote: reason,
          decidedById: actorId,
          decidedAt: new Date(),
        },
      });
      await tx.payrollSubmission.update({
        where: { id: s.id },
        data: { baseSalary, netTotal },
      });
      if (hoursPart) {
        // Its figure moved, so whatever approval it carried no longer vouches
        // for it.
        await tx.payrollPart.update({
          where: { id: hoursPart.id },
          data: { salary: hoursTotal, approvedAt: null, approvedById: null },
        });
      }
      await applyTransition(tx, {
        submissionId: s.id,
        from: s.status,
        to: s.status,
        actorId,
        note: `Hours salary changed by ${signedMoney(amount!)} (${meName}): ${reason}. Base salary now ${formatMoney(baseSalary)}, net ${formatMoney(netTotal)}.`,
      });
      await regenerateInvoicePdf(tx, s.id);
      await notify(
        tx,
        sub.userId,
        "PAYROLL",
        `${meName} approved a ${signedMoney(amount!)} change to your ${label} hours: “${reason}”. Your request is now ${formatMoney(netTotal)} net.`,
      );
    });
  } catch (e) {
    if (e instanceof Refusal) return fail(e.message);
    throw e;
  }
  revalidate();
  return { ok: true };
}
