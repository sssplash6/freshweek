import { NOT_FOUND, refused, type ToolResult } from "@/lib/mcp/define";
import type { ToolContext } from "@/lib/mcp/context";
import { prisma } from "@/lib/prisma";

/** Finding the person and the department a tool is about to act on. */

/** How the pages write somebody who may not have given a name yet. */
export const nameOf = (u: { name: string | null; email: string | null }) =>
  u.name ?? u.email ?? "—";

export const personById = (id: string) =>
  prisma.user.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      email: true,
      approvedAt: true,
      memberships: { select: { departmentId: true, role: true } },
    },
  });

export const departmentById = (id: string) =>
  prisma.department.findUnique({
    where: { id },
    select: { id: true, name: true, mini: true },
  });

export const seatOf = (userId: string, departmentId: string) =>
  prisma.departmentMembership.findUnique({
    where: { userId_departmentId: { userId, departmentId } },
    select: { role: true },
  });

/** Who leads a department now, for saying when nobody does any more. */
export const leadCount = (departmentId: string) =>
  prisma.departmentMembership.count({ where: { departmentId, role: "LEAD" } });

/** Whether they hold the LEAD seat there. Admins count as holding every one, as in the actions. */
export async function runs(
  { facts }: ToolContext,
  departmentId: string,
): Promise<boolean> {
  return (
    facts.isAdmin ||
    (await facts.leadOf()).some((seat) => seat.departmentId === departmentId)
  );
}

const plain = (words: string) =>
  words.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * For what can't be undone. On the website the person clicks Delete beside a
 * name; here the id says nothing to whoever is asked to allow the call, and a
 * wrong one looks like a right one. So the name is sent too and has to match.
 */
export function wrongName(given: string, actual: string): ToolResult | null {
  if (plain(given) === plain(actual)) return null;
  return refused(
    `That id belongs to ${actual}, not ${given.trim()}. Nothing was deleted. Check with the person which one they mean.`,
    "name",
  );
}

export const unknownPerson = () => refused(NOT_FOUND, "person_id");
export const unknownDepartment = () => refused(NOT_FOUND, "department_id");
