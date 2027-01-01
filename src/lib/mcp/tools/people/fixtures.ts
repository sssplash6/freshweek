import { vi } from "vitest";

import { prisma } from "@/lib/prisma";
import { anEmail, aPerson } from "@/test/mcp";

/** People for the tests of the tools about people. Nothing but a test imports this. */

/** Also signs their address up as an admin's, for the rest of the file. */
export async function anAdmin(name = "Admin") {
  const email = anEmail();
  vi.stubEnv("ADMIN_EMAILS", `${process.env.ADMIN_EMAILS ?? ""},${email}`);
  return aPerson({ name, email });
}

/** A department with somebody leading it and somebody in it. */
export async function aTeam() {
  const lead = await aPerson({ name: "Lead", role: "LEAD" });
  const { departmentId } = await prisma.departmentMembership.findFirstOrThrow({
    where: { userId: lead.id },
  });
  const member = await aPerson({ name: "Member", departmentId });
  return { lead, member, departmentId };
}

/** What somebody was notified of, oldest first. */
export const noticesOf = async (userId: string) =>
  (
    await prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
    })
  ).map((notice) => notice.message);
