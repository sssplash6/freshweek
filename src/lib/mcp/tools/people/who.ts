import { manageableUserIds } from "@/lib/manage";
import { marketingMembers } from "@/lib/marketingAccess";
import type { ToolContext } from "@/lib/mcp/context";
import { meetingPeople } from "@/lib/meetingNotesJobs";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";

/**
 * Who the website offers this person when they pick somebody. Each picker has
 * its own crowd, and a tool that acts on people asks here as well: what is
 * listed and what is accepted can't drift apart.
 */
export const PURPOSES = [
  "delegate",
  "assign",
  "fine_or_bonus",
  "report",
  "meeting",
  "marketing",
  "department",
] as const;

export type Purpose = (typeof PURPOSES)[number];

/** The people offered for `purpose`, or null when this person has no such picker. */
export async function offeredFor(
  { user, facts }: ToolContext,
  purpose: Purpose,
): Promise<Prisma.UserWhereInput | null> {
  switch (purpose) {
    // A pending sign-up can't reach the dashboard, so nothing sent to them
    // would be seen.
    case "delegate":
      return { id: { not: user.id }, approvedAt: { not: null } };

    case "assign": {
      const scope = await facts.manages();
      if (scope !== "all") return scope.size > 0 ? onlyThese(scope) : null;
      // The dashboard offers an admin everybody approved but themselves, and
      // the panel of a department they lead everybody seated in it.
      const led = (await facts.leadOf()).map((seat) => seat.departmentId);
      return {
        OR: [
          { id: { not: user.id }, approvedAt: { not: null } },
          { memberships: { some: { departmentId: { in: led } } } },
        ],
      };
    }

    // Unlike assigning, a lead may do this to themselves (lib/manage.ts).
    case "fine_or_bonus": {
      const scope = await manageableUserIds(user, { allowSelf: true });
      if (scope === "all") return {};
      return scope.size > 0 ? onlyThese(scope) : null;
    }

    case "report":
      return { id: { not: user.id } };

    case "meeting":
      return onlyThese((await meetingPeople()).map((one) => one.id));

    case "marketing":
      if (!(await facts.isMarketing())) return null;
      return onlyThese((await marketingMembers()).map((one) => one.id));

    // The panel offers whoever leads one everybody who has been let in.
    case "department":
      return facts.isAdmin || (await facts.leadOf()).length > 0
        ? { approvedAt: { not: null } }
        : null;
  }
}

const onlyThese = (ids: Iterable<string>): Prisma.UserWhereInput => ({
  id: { in: [...ids] },
});

export type Named = { id: string; name: string };

export const nameOf = (one: {
  name: string | null;
  email: string | null;
}): string => one.name ?? one.email ?? "Someone";

/**
 * These people by name, in the order given and each once. Null when even one of
 * them is not somebody this person may pick, whether or not they exist.
 */
export async function pick(
  ctx: ToolContext,
  purpose: Purpose,
  ids: readonly string[],
): Promise<Named[] | null> {
  const wanted = [...new Set(ids)];
  const offered = await offeredFor(ctx, purpose);
  if (offered === null) return null;
  const found = await prisma.user.findMany({
    where: { AND: [{ id: { in: wanted } }, offered] },
    select: { id: true, name: true, email: true },
  });
  if (found.length !== wanted.length) return null;
  return wanted.map((id) => ({
    id,
    name: nameOf(found.find((one) => one.id === id)!),
  }));
}

/** "Ann", "Ann and Bob", "Ann, Bob and 3 others". */
export function namesOf(people: readonly Named[], most = 10): string {
  const names = people.slice(0, most).map((one) => one.name);
  const left = people.length - names.length;
  if (left > 0) names.push(`${left} ${left === 1 ? "other" : "others"}`);
  return names.length > 1
    ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
    : names[0];
}
