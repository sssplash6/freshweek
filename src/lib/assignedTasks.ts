// Server-only: tasks one person assigned to another, from either end. Takes the
// id of the person whose list it is and asks nobody's permission: callers pass
// the signed-in person's own.

import { prisma } from "@/lib/prisma";

/** What leadership has assigned to this person, unfinished ones after finished. */
export function tasksAssignedTo(userId: string) {
  return prisma.assignedTask.findMany({
    where: { userId },
    orderBy: [{ completedAt: "asc" }, { createdAt: "desc" }],
    select: {
      id: true,
      title: true,
      note: true,
      scope: true,
      deadline: true,
      completedAt: true,
    },
  });
}

/** What this person has assigned to others. */
export function tasksAssignedBy(userId: string) {
  return prisma.assignedTask.findMany({
    where: { assignedById: userId },
    orderBy: [{ completedAt: "asc" }, { createdAt: "desc" }],
    select: {
      id: true,
      title: true,
      note: true,
      scope: true,
      deadline: true,
      completedAt: true,
      user: { select: { id: true, name: true, email: true, avatar: true } },
    },
  });
}
