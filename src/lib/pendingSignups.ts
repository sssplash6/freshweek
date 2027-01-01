// Server-only: the sign-ups waiting to be let in, oldest first, for /admin,
// /department and the MCP connector (lib/mcp/tools/departments.ts). It does not
// ask who is asking: the pages and the tool do, first.

import { prisma } from "@/lib/prisma";

/**
 * The department each named on /pending rides along: it is what tells a reviewer
 * whose new joiner this is, and every reviewer sees the whole queue.
 */
export function pendingSignups() {
  return prisma.user.findMany({
    where: { approvedAt: null },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      name: true,
      email: true,
      avatar: true,
      createdAt: true,
      requestedDepartment: { select: { id: true, name: true } },
    },
  });
}
