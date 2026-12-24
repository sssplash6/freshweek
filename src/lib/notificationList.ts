// Server-only: somebody's own notifications, for the notifications page and the
// MCP connector (lib/mcp/tools/account.ts), so both reach equally far back.

import { prisma } from "@/lib/prisma";

/** How many notifications one page load carries. */
export const NOTIFICATION_LIMIT = 200;

/** The latest ones, newest first, and whether there are older ones left out. */
export async function notificationsOf(userId: string) {
  // Fetch one past the limit purely to learn whether there are older ones —
  // the page claims to show everything, so if it can't, it has to say so.
  const page = await prisma.notification.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: NOTIFICATION_LIMIT + 1,
    select: {
      id: true,
      type: true,
      message: true,
      createdAt: true,
      readAt: true,
    },
  });
  const truncated = page.length > NOTIFICATION_LIMIT;
  return {
    notifications: truncated ? page.slice(0, NOTIFICATION_LIMIT) : page,
    truncated,
  };
}

/** How many are unread, of any age: the number on the bell. */
export function unreadCountOf(userId: string): Promise<number> {
  return prisma.notification.count({ where: { userId, readAt: null } });
}
