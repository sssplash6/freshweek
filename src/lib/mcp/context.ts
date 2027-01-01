// Server-only: who is asking, handed to every tool.

import { isAdmin } from "@/lib/admin";
import { isApprovedUser } from "@/lib/approval";
import { isDailyReporter, isDailyReportRecipient } from "@/lib/dailyReports";
import { manageableUserIds } from "@/lib/manage";
import { marketingAccess, isMarketingUser } from "@/lib/marketingAccess";
import { mcpOrigin } from "@/lib/mcp/config";
import { hasNotepad } from "@/lib/notepad";
import { canSeeAllPayroll, isFinance } from "@/lib/payroll";
import { approvalScopeFor } from "@/lib/payrollApproval";
import { ledDepartmentIds } from "@/lib/payrollParts";
import { prisma } from "@/lib/prisma";
import { isProfileComplete } from "@/lib/profile";
import type { TeamRole } from "@/lib/team";
import type { User } from "@/generated/prisma/client";

/**
 * `user` comes from the token and from nowhere else: no tool takes an argument
 * that says whose name to act in.
 */
export type ToolContext = {
  user: User;
  scopes: readonly string[];
  /** The connection this call came through, and the app at the other end of it. */
  grantId: string;
  clientId: string;
  clientHost: string;
  /** This site's address, no slash on the end. */
  origin: string;
  facts: Facts;
};

/** One of this person's seats, and the hat they wear in it. */
export type Seat = {
  departmentId: string;
  name: string;
  mini: boolean;
  role: TeamRole;
};

/**
 * What the website's own functions say about this person. The ones that need
 * the database are asked at most once a request, and only if a tool wants to
 * know: every tool asks whether it is this person's when the list is made.
 *
 * These decide what somebody is SHOWN. Every gate inside an action or a loader
 * still asks for itself.
 */
export type Facts = {
  /** On the admin list (lib/admin.ts). */
  isAdmin: boolean;
  /** Decides and pays pay requests (lib/payroll.ts). */
  isFinance: boolean;
  /** Reads all of payroll. Not every admin does, and some who aren't admins do. */
  seesAllPayroll: boolean;
  /** Owes a daily report (lib/dailyReports.ts). */
  isDailyReporter: boolean;
  /** Reads the daily reports. One person, and not the admins. */
  isReportRecipient: boolean;
  /** Has the private notepad (lib/notepad.ts). */
  hasNotepad: boolean;
  /** Whether the site is open to them at all. False is somebody on /pending. */
  approved: () => Promise<boolean>;
  /** Whether /onboarding is behind them, as the dashboard asks. */
  onboarded: () => Promise<boolean>;
  /** Every department they sit in, by name. */
  memberships: () => Promise<Seat[]>;
  /** The ones they lead, mini departments included: what the "Dep. lead" label means. */
  leadOf: () => Promise<Seat[]>;
  /** The ids of the ones they lead that carry a lead's powers: no mini ones. */
  leadsWithPowers: () => Promise<Set<string>>;
  /** Who they may assign to, fine and reward: "all" for an admin, themselves not counted. */
  manages: () => Promise<"all" | Set<string>>;
  /** Whose pay requests they may approve, their own included if they lead. Paying is narrower. */
  approvesPayOf: () => Promise<Set<string>>;
  /** Works in the content plan: the Marketing department, and admins. */
  isMarketing: () => Promise<boolean>;
  /** May open the content plan: those, and any department's lead to look. */
  seesContentPlan: () => Promise<boolean>;
};

function lazily<T>(ask: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined;
  return () => (answer ??= ask());
}

export function factsFor(user: User): Facts {
  const { email } = user;
  const memberships = lazily(async () => {
    const seats = await prisma.departmentMembership.findMany({
      where: { userId: user.id },
      orderBy: { department: { name: "asc" } },
      select: {
        role: true,
        department: { select: { id: true, name: true, mini: true } },
      },
    });
    return seats.map(({ role, department: { id, ...department } }) => ({
      departmentId: id,
      ...department,
      role,
    }));
  });
  return {
    isAdmin: isAdmin(email),
    isFinance: isFinance(email),
    seesAllPayroll: canSeeAllPayroll(email),
    isDailyReporter: isDailyReporter(email),
    isReportRecipient: isDailyReportRecipient(email),
    hasNotepad: hasNotepad(email),
    approved: lazily(() => isApprovedUser(user)),
    onboarded: lazily(async () =>
      isProfileComplete({ ...user, memberships: await memberships() }),
    ),
    memberships,
    leadOf: lazily(async () =>
      (await memberships()).filter((seat) => seat.role === "LEAD"),
    ),
    leadsWithPowers: lazily(() => ledDepartmentIds(prisma, user.id)),
    manages: lazily(() => manageableUserIds(user)),
    approvesPayOf: lazily(() => approvalScopeFor(prisma, user.id)),
    isMarketing: lazily(async () => (await marketingAccess(user)) !== null),
    seesContentPlan: lazily(() => isMarketingUser(user)),
  };
}

export function contextFor(
  caller: Omit<ToolContext, "origin" | "facts">,
): ToolContext {
  return { ...caller, origin: mcpOrigin(), facts: factsFor(caller.user) };
}
