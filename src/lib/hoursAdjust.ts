// Server-only: changing an hours-based salary. The filer can't edit it (it is
// their Freshlog hours); they ask, and someone who knows the work decides:
//
//   • the lead of the department their hours are paid through — on a split
//     request the part marked `carriesHours`, otherwise any department they
//     sit in as a member (lib/payrollApproval.ts approvingLeadsFor);
//   • finance, when there is no such lead, or the filer IS that lead. Nobody
//     decides a change to their own pay.
//
// Only while the request sits on the lead's desk (WITH_LEAD): that is where the
// numbers are still being vouched for. After that, finance declines it back.
// An approval adds a signed whole-dollar amount to the salary, re-renders the
// invoice, and un-approves the hours part of a split request (its figure
// moved); the request itself still needs the lead's ordinary approval.

import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { approvingLeadsFor } from "@/lib/payrollApproval";
import { payDepartmentsFor } from "@/lib/payrollParts";
import { financeEmails, reviewerUsers } from "@/lib/payroll";

type Db = Prisma.TransactionClient | typeof prisma;


/**
 * Who may decide a change to `submission`'s hours salary, and whether that is
 * finance standing in (no lead, or the filer is the lead).
 */
export async function adjustmentDeciders(
  db: Db,
  submission: {
    userId: string;
    parts: { departmentId: string | null; carriesHours: boolean }[];
  },
): Promise<{ ids: string[]; finance: boolean }> {
  let leadIds: string[];
  const hoursPart = submission.parts.find((p) => p.carriesHours);
  if (hoursPart) {
    const departments = await payDepartmentsFor(db, submission.userId);
    leadIds =
      departments.find((d) => d.id === hoursPart.departmentId)?.approverIds ?? [];
  } else {
    leadIds = (await approvingLeadsFor(db, submission.userId)).map((l) => l.id);
  }
  leadIds = leadIds.filter((id) => id !== submission.userId);
  if (leadIds.length > 0) return { ids: leadIds, finance: false };
  const finance = await reviewerUsers(db, financeEmails());
  return {
    ids: finance.map((u) => u.id).filter((id) => id !== submission.userId),
    finance: true,
  };
}

/**
 * Whether a request's hours salary can still be changed: while it sits on the
 * desk of whoever decides the change. That is the lead's desk (WITH_LEAD); for
 * someone with no lead to decide, the request goes straight to finance
 * (SUBMITTED), and finance decides there, before paying.
 */
export function openForAdjustment(
  status: string,
  deciders: { finance: boolean },
): boolean {
  return status === "WITH_LEAD" || (deciders.finance && status === "SUBMITTED");
}

/** Whether a request has a change to its hours salary waiting on a decision. */
export async function pendingAdjustment(db: Db, submissionId: string) {
  return db.payrollHoursAdjustment.findFirst({
    where: { submissionId, status: "PENDING" },
    select: { id: true },
  });
}

export { MAX_ADJUSTMENT, parseAdjustmentAmount, signedMoney } from "@/lib/hoursPay";
