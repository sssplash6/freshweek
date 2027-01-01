// Server-only: the reports people file about each other. Who may see which is
// decided here, for the page and for anything else that lists them: an admin
// sees every one, anybody else only the ones they filed themselves. A person a
// report is about is never told of it.

import { prisma } from "@/lib/prisma";
import type { ColleagueReportStatus } from "@/generated/prisma/enums";

/** How far back the list reaches. */
export const REPORTS_SHOWN = 200;

export function colleagueReports(
  viewer: { id: string; isAdmin: boolean },
  status: ColleagueReportStatus | null,
) {
  return prisma.colleagueReport.findMany({
    where: {
      ...(viewer.isAdmin ? {} : { reporterId: viewer.id }),
      ...(status ? { status } : {}),
    },
    // Oldest-open-first would bury today's report under a backlog; newest first
    // matches every other feed in the app.
    orderBy: { createdAt: "desc" },
    take: REPORTS_SHOWN,
    select: {
      id: true,
      reason: true,
      createdAt: true,
      status: true,
      closedAt: true,
      resolution: true,
      legacyReporter: true,
      legacySubjects: true,
      reporter: { select: { id: true, name: true, email: true, avatar: true } },
      closedBy: { select: { name: true, email: true } },
      subjects: {
        select: {
          user: { select: { id: true, name: true, email: true, avatar: true } },
        },
      },
    },
  });
}
