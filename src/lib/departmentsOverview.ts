// Server-only: the whole org for /departments and the MCP connector
// (lib/mcp/tools/departments.ts). It does not ask who is asking: the page and
// the tool do, first.

import { prisma } from "@/lib/prisma";

/** Every department with its seats, and everyone with how many seats they hold. */
export async function departmentsOverview() {
  const [departments, users] = await Promise.all([
    prisma.department.findMany({
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        mini: true,
        memberships: {
          // Leads first (enum order), then alphabetically.
          orderBy: [
            { role: "asc" },
            { user: { name: "asc" } },
            { user: { email: "asc" } },
          ],
          select: {
            role: true,
            user: {
              select: { id: true, name: true, email: true, avatar: true },
            },
          },
        },
      },
    }),
    // Everyone, for the add-person selects — and to find who holds no seat at
    // all (mid-onboarding, or their departments were deleted).
    prisma.user.findMany({
      orderBy: [{ name: "asc" }, { email: "asc" }],
      select: {
        id: true,
        name: true,
        email: true,
        avatar: true,
        memberships: { select: { departmentId: true } },
      },
    }),
  ]);
  return { departments, users };
}
