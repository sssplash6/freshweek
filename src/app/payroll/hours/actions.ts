"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { requireFinance } from "@/lib/payroll";
import { hasHoursHistory } from "@/lib/hoursBilling";
import { isPayrollOpenFor } from "@/lib/payrollTypes";

export type LinkResult = { ok: true } | { ok: false; error: string };

/**
 * Point a FreshWeek account at the Freshlog account whose hours pay it, when
 * the two emails differ. Finance only. Refused once the account has been paid
 * by the hour: switching then would read every session already billed as gone
 * from Freshlog and reverse it. Blank clears the link (match on sign-in email).
 */
export async function linkFreshlogEmail(userId: string, raw: string): Promise<LinkResult> {
  const session = await auth();
  if (!isPayrollOpenFor(session?.user?.email)) return { ok: false, error: "Payroll is closed right now." };
  await requireFinance(session);

  const email = raw.trim().toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, error: "That doesn't look like an email address." };
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, freshlogEmail: true },
  });
  if (!user) return { ok: false, error: "That account is gone." };
  const next = email && email !== user.email?.toLowerCase() ? email : null;
  if (next === user.freshlogEmail) return { ok: true };
  if (await hasHoursHistory(prisma, user.id)) {
    return {
      ok: false,
      error: "This person has already been paid by their Freshlog hours, so their link can't change — it would reverse every session already paid. Ask the admin.",
    };
  }
  if (next) {
    const taken = await prisma.user.findFirst({
      where: {
        id: { not: user.id },
        OR: [{ freshlogEmail: next }, { email: { equals: next, mode: "insensitive" } }],
      },
      select: { id: true },
    });
    if (taken) return { ok: false, error: "Another FreshWeek account already uses that Freshlog email." };
  } else if (user.email) {
    // Clearing the link falls back to the sign-in email, which someone else
    // may have been linked to.
    const taken = await prisma.user.findFirst({
      where: { id: { not: user.id }, freshlogEmail: user.email.trim().toLowerCase() },
      select: { id: true },
    });
    if (taken) return { ok: false, error: "Another FreshWeek account is linked to this person's sign-in email in Freshlog." };
  }
  await prisma.user.update({ where: { id: user.id }, data: { freshlogEmail: next } });
  revalidatePath("/payroll/hours");
  return { ok: true };
}
