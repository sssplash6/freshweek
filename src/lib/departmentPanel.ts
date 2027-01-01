// Server-only: the departments somebody leads and the people in them, for
// /department and the MCP connector (lib/mcp/tools/departments.ts). Only the
// departments `userId` holds a LEAD seat in are read, mini ones included.

import { prisma } from "@/lib/prisma";

export async function ledDepartments(userId: string) {
  const led = await prisma.departmentMembership.findMany({
    where: { userId, role: "LEAD" },
    orderBy: { department: { name: "asc" } },
    select: {
      department: {
        select: {
          id: true,
          name: true,
          mini: true,
          memberships: {
            // The whole department, leads included — the viewer is a seat in
            // their own team list, not an absence from it. Leads first (enum
            // order puts LEAD before MEMBER), then alphabetically.
            orderBy: [
              { role: "asc" },
              { user: { name: "asc" } },
              { user: { email: "asc" } },
            ],
            select: {
              role: true,
              user: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                  avatar: true,
                  // Every seat they hold, for canDeleteAccount: deleting an
                  // account is only offered when all of them are yours.
                  memberships: { select: { departmentId: true, role: true } },
                  weeks: {
                    where: { isCurrent: true },
                    select: {
                      submittedAt: true,
                      createdAt: true,
                      goals: {
                        select: {
                          completedAt: true,
                          manualPercent: true,
                          subtasks: { select: { isDone: true } },
                        },
                      },
                    },
                  },
                  penalties: {
                    where: { paidAt: null },
                    select: { amount: true, paidAmount: true },
                  },
                  assignedTasks: {
                    where: { completedAt: null },
                    select: { id: true },
                  },
                  // Their bonuses, so a lead can fix one they got wrong
                  // instead of asking an admin to. Capped: the panel is for
                  // correcting a recent award, not an audit trail.
                  bonuses: {
                    orderBy: { createdAt: "desc" },
                    take: 10,
                    select: {
                      id: true,
                      amount: true,
                      note: true,
                      createdAt: true,
                      payrollSubmissionId: true,
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  return led.map(({ department }) => department);
}

type LedPerson = Awaited<
  ReturnType<typeof ledDepartments>
>[number]["memberships"][number]["user"];

/**
 * The week the panel shows for them. A redeploy race can leave duplicate
 * current weeks; prefer the submitted one, then the fullest (same tie-break as
 * getOrCreate).
 */
export function panelWeek(u: Pick<LedPerson, "weeks">) {
  return [...u.weeks].sort(
    (a, b) =>
      Number(b.submittedAt != null) - Number(a.submittedAt != null) ||
      b.goals.length - a.goals.length ||
      a.createdAt.getTime() - b.createdAt.getTime(),
  )[0];
}
