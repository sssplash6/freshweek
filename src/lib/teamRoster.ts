// Server-only: the team directory, read. Open to every approved account, which
// the caller has checked.

import { prisma } from "@/lib/prisma";
import { resolveAvatar } from "@/lib/avatar";
import { formatYmd, toYmd } from "@/lib/dates";
import { departmentLine, isLead } from "@/lib/team";
import type { TeamRow } from "@/lib/teamDirectory";

export async function teamRoster(viewerId: string): Promise<TeamRow[]> {
  // Approved teammates only. Keyed off a name alone, the directory also listed
  // sign-ups still waiting in the queue — people who can't reach any page but
  // /pending — handing their name and email to the whole company as though they
  // already worked here. Everyone predating the approval gate was backfilled as
  // approved by its migration, so nobody real drops off.
  const members = await prisma.user.findMany({
    where: { name: { not: null }, approvedAt: { not: null } },
    select: {
      id: true,
      name: true,
      email: true,
      avatar: true,
      memberships: {
        select: { role: true, department: { select: { name: true } } },
      },
      workPhone: true,
      telegramUsername: true,
      linkedin: true,
      instagram: true,
      birthday: true,
    },
    orderBy: [{ name: "asc" }, { email: "asc" }],
  });

  // Shape each person once; the search, the phone cards and the desktop table
  // are all renderings of this same list, not separate queries.
  return members.map((m) => {
    const avatar = resolveAvatar(m.avatar, m.email ?? m.name);
    return {
      id: m.id,
      name: m.name,
      isYou: m.id === viewerId,
      emoji: avatar.emoji,
      bg: avatar.bg,
      department: departmentLine(m.memberships),
      lead: isLead(m.memberships),
      email: m.email,
      workPhone: m.workPhone,
      telegram: m.telegramUsername,
      linkedin: m.linkedin,
      instagram: m.instagram,
      birthdayLabel: m.birthday ? formatYmd(toYmd(m.birthday)) : null,
    };
  });
}
