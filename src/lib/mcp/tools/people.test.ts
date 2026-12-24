import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { forgetHits } from "@/lib/mcp/limits";
import { anAdmin, aTeam } from "@/lib/mcp/tools/people/fixtures";
import { prisma } from "@/lib/prisma";
import { aPerson, callTool, wordsOf } from "@/test/mcp";
import type { User } from "@/generated/prisma/client";

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
beforeEach(() => {
  forgetHits();
});

type Row = { id: string; name: string; department: string | null };

/** Everybody the tool lists for a purpose, page after page; null when it refuses. */
async function offered(user: User, purpose: string, query?: string) {
  const rows: Row[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const result = await callTool(user, "list_people", {
      purpose,
      query,
      limit: 200,
      offset,
    });
    if (result.isError) return null;
    const page = result.structuredContent as {
      people: Row[];
      next_offset: number | null;
    };
    rows.push(...page.people);
    offset = page.next_offset;
  }
  return rows;
}
const ids = (rows: Row[] | null) => rows?.map((row) => row.id);

async function aPending() {
  const one = await aPerson({ name: `Pending ${randomUUID()}` });
  await prisma.user.update({
    where: { id: one.id },
    data: { approvedAt: null },
  });
  return one;
}

describe("list_people", () => {
  it("offers a member colleagues to delegate to, and nobody to assign to or fine", async () => {
    const { lead, member } = await aTeam();
    const pending = await aPending();
    const delegate = ids(await offered(member, "delegate"));
    expect(delegate).toContain(lead.id);
    expect(delegate).not.toContain(member.id);
    expect(delegate).not.toContain(pending.id);
    expect(await offered(member, "assign")).toBeNull();
    expect(await offered(member, "fine_or_bonus")).toBeNull();
    expect(await offered(member, "marketing")).toBeNull();
  });

  it("offers who assigned tasks, sits in Marketing or was in a meeting", async () => {
    const { lead, member } = await aTeam();
    const outsider = await aPerson({ name: "Outsider" });
    const boss = await anAdmin();
    const marketing = await prisma.department.create({
      data: { name: "Marketing" },
    });
    const maker = await aPerson({ departmentId: marketing.id });
    const pending = await aPending();
    expect(ids(await offered(lead, "assign"))).toEqual([member.id]);
    const byBoss = ids(await offered(boss, "assign"));
    expect(byBoss).toEqual(expect.arrayContaining([lead.id, outsider.id]));
    expect(byBoss).not.toContain(boss.id);
    expect(ids(await offered(maker, "marketing"))).toEqual([maker.id]);
    const met = ids(await offered(member, "meeting"));
    expect(met).toEqual(expect.arrayContaining([member.id, outsider.id]));
    expect(met).not.toContain(pending.id);
    // Whom a lead may add is anybody let in, and not only who is theirs.
    const addable = ids(await offered(lead, "department"));
    expect(addable).toEqual(expect.arrayContaining([outsider.id, boss.id]));
    expect(addable).not.toContain(pending.id);
    expect(await offered(member, "department")).toBeNull();
  });

  it("says that somebody is on the team when they can't be picked", async () => {
    const { lead } = await aTeam();
    await aPerson({ name: "Zuhra Far" });
    const look = async (query: string) =>
      wordsOf(
        await callTool(lead, "list_people", { purpose: "assign", query }),
      );
    expect(await look("zuhra")).toContain(
      "Somebody on the team matches that, but nobody the signed-in person may pick for assign",
    );
    expect(await look("nobody by this name")).not.toContain("on the team");
  });

  it("offers a lead their own members, and themselves only for money", async () => {
    const { lead, member } = await aTeam();
    await aTeam();
    expect(ids(await offered(lead, "assign"))).toEqual([member.id]);
    expect(ids(await offered(lead, "fine_or_bonus"))?.sort()).toEqual(
      [lead.id, member.id].sort(),
    );
  });

  it("offers an admin the whole company", async () => {
    const boss = await anAdmin();
    const { member } = await aTeam();
    expect(ids(await offered(boss, "assign"))).toContain(member.id);
    expect(ids(await offered(boss, "assign"))).not.toContain(boss.id);
    expect(ids(await offered(boss, "fine_or_bonus"))).toEqual(
      expect.arrayContaining([member.id, boss.id]),
    );
  });

  it("finds by words from the name and department, and shows no contact details", async () => {
    const { member, departmentId } = await aTeam();
    const name = `Zed ${randomUUID()}`;
    const found = await aPerson({ name, departmentId });
    const department = await prisma.department.findUniqueOrThrow({
      where: { id: departmentId },
    });
    const rows = await offered(
      member,
      "delegate",
      `${name.toUpperCase()} ${department.name}`,
    );
    expect(rows).toEqual([
      { id: found.id, name, department: department.name, is_me: false },
    ]);
  });
});

describe("list_team", () => {
  it("shows what the page shows, and links to the same people as a spreadsheet", async () => {
    const { member, departmentId } = await aTeam();
    const name = `Quill ${randomUUID()}`;
    const one = await aPerson({ name, departmentId, role: "LEAD" });
    await prisma.user.update({
      where: { id: one.id },
      data: { birthday: new Date("1990-03-05") },
    });
    const result = await callTool(member, "list_team", { query: name });
    expect(result.structuredContent).toMatchObject({
      total: 1,
      leads: 1,
      people: [
        {
          id: one.id,
          name,
          lead: true,
          is_me: false,
          email: one.email,
          work_phone: "+998 90 000 00 00",
        },
      ],
    });
    const { excel_url } = result.structuredContent as { excel_url: string };
    expect(new URL(excel_url).pathname).toBe("/team/export");
    expect(new URL(excel_url).searchParams.get("q")).toBe(name);
    // Colleagues see the day and never the age.
    expect(JSON.stringify(result)).not.toContain("1990");
  });

  it("leaves out somebody not yet let in", async () => {
    const { member } = await aTeam();
    const pending = await aPending();
    const result = await callTool(member, "list_team", { query: pending.name });
    expect(result.structuredContent).toMatchObject({ people: [], total: 0 });
  });
});
