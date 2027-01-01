import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AdminTabs } from "@/app/admin/_components/AdminTabs";
import { AiAccessPanel } from "@/app/admin/_components/AiAccessPanel";
import AdminPage from "@/app/admin/page";
import { redirectTarget } from "@/lib/mcp/define";
import { prisma } from "@/lib/prisma";
import { session } from "@/test/auth";
import { anEmail, aPerson } from "@/test/mcp";
import type { User } from "@/generated/prisma/client";

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));

const signedIn = (user: User) =>
  session.mockResolvedValue({
    user: { id: user.id, email: user.email },
    expires: "2100-01-01T00:00:00Z",
  });

beforeEach(() => vi.stubEnv("MCP_ENABLED", "1"));
afterEach(() => vi.unstubAllEnvs());

/** What every element of this kind on the page was given. */
function givenTo(kind: unknown, node: ReactNode): Record<string, unknown>[] {
  if (Array.isArray(node)) return node.flatMap((one) => givenTo(kind, one));
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [
    ...(node.type === kind ? [node.props] : []),
    ...Object.values(node.props).flatMap((one) =>
      givenTo(kind, one as ReactNode),
    ),
  ];
}
const open = async () => {
  const page = await AdminPage({
    searchParams: Promise.resolve({ tab: "ai" }),
  });
  return {
    tabs: givenTo(AdminTabs, page)[0],
    people: givenTo(AiAccessPanel, page)[0]?.people as
      { id: string; aiAccess: boolean }[] | undefined,
  };
};

describe("Claude and ChatGPT in the Admin panel", () => {
  it("lists the team, all off, without who is still waiting; and nothing while the connector is off", async () => {
    const boss = await aPerson({ ai: false });
    vi.stubEnv("ADMIN_EMAILS", boss.email!);
    const member = await aPerson({ ai: false });
    // In on sight, without an approval row.
    const company = await prisma.user.create({
      data: { email: "somebody@freshman.academy", name: "Somebody" },
    });
    const waiting = await prisma.user.create({
      data: { email: anEmail(), name: "Waiting" },
    });
    signedIn(boss);
    const { tabs, people } = await open();
    expect(tabs).toEqual({ tab: "ai", ai: true });
    expect(people!.map((one) => one.id).sort()).toEqual(
      [boss.id, member.id, company.id].sort(),
    );
    expect(people!.every((one) => one.aiAccess === false)).toBe(true);

    // Left on for somebody who is off the team: an admin has to be able to see it.
    await prisma.user.update({
      where: { id: waiting.id },
      data: { aiAccess: true },
    });
    expect((await open()).people!.map((one) => one.id)).toContain(waiting.id);

    vi.stubEnv("MCP_ENABLED", "");
    expect(await open()).toEqual({
      tabs: { tab: "current", ai: false },
      people: undefined,
    });
  });

  it("is an admin's only", async () => {
    signedIn(await aPerson({ role: "LEAD" }));
    expect(redirectTarget(await open().catch((error) => error))).toBe(
      "/dashboard",
    );
  });
});
