import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { NOT_FOUND } from "@/lib/mcp/define";
import { forgetHits } from "@/lib/mcp/limits";
import { prisma } from "@/lib/prisma";
import { aPerson, callTool, wordsOf } from "@/test/mcp";
import { anAdmin, aTeam, noticesOf } from "@/lib/mcp/tools/people/fixtures";

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
beforeEach(() => {
  forgetHits();
});

const taskFor = (
  userId: string,
  assignedById: string,
  data: Partial<{
    title: string;
    note: string;
    deadline: Date;
    completedAt: Date;
    scope: "WEEKLY" | "MONTHLY";
  }> = {},
) =>
  prisma.assignedTask.create({
    data: { userId, assignedById, title: "Call the school", ...data },
  });
const read = (id: string) => prisma.assignedTask.findUnique({ where: { id } });

describe("list_assigned_tasks", () => {
  it("keeps the two directions apart, and other people's out of both", async () => {
    const { lead, member } = await aTeam();
    const outsider = await aPerson();
    await taskFor(member.id, lead.id, {
      title: "Finished",
      completedAt: new Date(),
    });
    const open = await taskFor(member.id, lead.id, {
      title: "Open",
      note: "Ring twice",
      deadline: new Date("2026-12-31"),
      scope: "MONTHLY",
    });
    await taskFor(outsider.id, outsider.id, { title: "Somebody else's" });

    const mine = await callTool(member, "list_assigned_tasks");
    expect(mine.structuredContent).toMatchObject({
      tasks: [
        {
          id: open.id,
          title: "Open",
          note: "Ring twice",
          period: "monthly",
          deadline: "2026-12-31",
          done: false,
        },
        { title: "Finished", done: true },
      ],
      total: 2,
      unfinished: 1,
    });
    expect(
      (await callTool(lead, "list_assigned_tasks")).structuredContent,
    ).toMatchObject({ total: 0 });

    const given = await callTool(lead, "list_assigned_tasks", {
      direction: "by_me",
      done: false,
      period: "monthly",
    });
    expect(given.structuredContent).toMatchObject({
      tasks: [{ id: open.id, assigned_to: { id: member.id, name: "Member" } }],
      total: 1,
    });
  });
});

describe("assign_tasks", () => {
  it("gives every person every title, and tells each of them once", async () => {
    const { lead, member, departmentId } = await aTeam();
    const second = await aPerson({ name: "Second", departmentId });
    const result = await callTool(lead, "assign_tasks", {
      person_ids: [member.id, second.id],
      titles: ["One", "Two"],
      deadline: "2026-12-31",
      note: "Soon",
      period: "monthly",
    });
    expect(result.isError).toBeFalsy();
    expect(wordsOf(result)).toContain("Member and Second");
    expect(wordsOf(result)).toContain("4 tasks in all");
    const made = await prisma.assignedTask.findMany({
      where: { assignedById: lead.id },
    });
    expect(made).toHaveLength(4);
    expect(made[0]).toMatchObject({
      note: "Soon",
      scope: "MONTHLY",
      deadline: new Date("2026-12-31"),
    });
    const said = (result.structuredContent as { tasks: { id: string }[] })
      .tasks;
    expect(said.map((one) => one.id).sort()).toEqual(
      made.map((one) => one.id).sort(),
    );
    expect(await noticesOf(member.id)).toHaveLength(1);
  });

  it("stops at the edge of a lead's department, in the words for nobody at all", async () => {
    const { lead, member } = await aTeam();
    const other = await aTeam();
    for (const stranger of [other.member.id, lead.id, randomUUID()]) {
      const result = await callTool(lead, "assign_tasks", {
        person_ids: [member.id, stranger],
        titles: [`Task for ${stranger}`],
      });
      expect([result.isError, wordsOf(result)]).toEqual([
        true,
        `person_ids: ${NOT_FOUND}`,
      ]);
    }
    expect(
      await prisma.assignedTask.count({ where: { assignedById: lead.id } }),
    ).toBe(0);
  });

  it("is not there for a plain member", async () => {
    const { member } = await aTeam();
    const result = await callTool(member, "assign_tasks", {
      person_ids: [member.id],
      titles: ["Mine"],
    });
    expect(result.isError).toBe(true);
    expect(
      await prisma.assignedTask.count({ where: { userId: member.id } }),
    ).toBe(0);
  });

  it("offers an admin everybody but a pending sign-up", async () => {
    const boss = await anAdmin();
    const { member } = await aTeam();
    const pending = await aPerson();
    await prisma.user.update({
      where: { id: pending.id },
      data: { approvedAt: null },
    });
    const to = (id: string) =>
      callTool(boss, "assign_tasks", { person_ids: [id], titles: ["Do it"] });
    expect((await to(member.id)).isError).toBeFalsy();
    expect(wordsOf(await to(pending.id))).toBe(`person_ids: ${NOT_FOUND}`);
    expect(wordsOf(await to(boss.id))).toBe(`person_ids: ${NOT_FOUND}`);
  });
});

describe("edit_assigned_task", () => {
  it("keeps what isn't mentioned, and clears what is null", async () => {
    const { lead, member } = await aTeam();
    const task = await taskFor(member.id, lead.id, {
      note: "Ring twice",
      deadline: new Date("2026-12-31"),
      scope: "MONTHLY",
    });
    await callTool(lead, "edit_assigned_task", {
      task_id: task.id,
      title: "Call the college",
    });
    expect(await read(task.id)).toMatchObject({
      title: "Call the college",
      note: "Ring twice",
      deadline: new Date("2026-12-31"),
      scope: "MONTHLY",
    });
    const cleared = await callTool(lead, "edit_assigned_task", {
      task_id: task.id,
      deadline: null,
      note: null,
      period: "weekly",
    });
    expect(wordsOf(cleared)).toContain(
      "Note: “Ring twice” before, nothing now.",
    );
    expect(await read(task.id)).toMatchObject({
      title: "Call the college",
      note: null,
      deadline: null,
      scope: "WEEKLY",
    });
    expect(await noticesOf(member.id)).toHaveLength(2);
  });

  it("tells nobody about an edit that changes nothing", async () => {
    const { lead, member } = await aTeam();
    const task = await taskFor(member.id, lead.id);
    const result = await callTool(lead, "edit_assigned_task", {
      task_id: task.id,
      title: task.title,
    });
    expect(result.isError).toBe(true);
    expect(await noticesOf(member.id)).toHaveLength(0);
  });

  it("is for whoever assigned it, or an admin", async () => {
    const { lead, member, departmentId } = await aTeam();
    const task = await taskFor(member.id, lead.id);
    // Leads the same person, but didn't give them this.
    const fellow = await aPerson({ role: "LEAD", departmentId });
    for (const [who, task_id] of [
      [fellow, task.id],
      [member, task.id],
      [lead, randomUUID()],
    ] as const) {
      const result = await callTool(who, "edit_assigned_task", {
        task_id,
        title: "Changed",
      });
      expect([result.isError, wordsOf(result)]).toEqual([
        true,
        `task_id: ${NOT_FOUND}`,
      ]);
    }
    const boss = await anAdmin();
    await callTool(boss, "edit_assigned_task", {
      task_id: task.id,
      title: "Changed",
    });
    expect((await read(task.id))?.title).toBe("Changed");
  });
});

describe("delete_assigned_task", () => {
  it("is an admin's, even over the lead who assigned it", async () => {
    const { lead, member } = await aTeam();
    const boss = await anAdmin();
    const task = await taskFor(member.id, lead.id);
    const refused = await callTool(lead, "delete_assigned_task", {
      task_id: task.id,
    });
    expect(refused.isError).toBe(true);
    expect(await read(task.id)).not.toBeNull();

    const gone = await callTool(boss, "delete_assigned_task", {
      task_id: task.id,
    });
    expect(wordsOf(gone)).toContain("“Call the school”");
    expect(wordsOf(gone)).toContain("Member");
    expect(await read(task.id)).toBeNull();
    expect(
      wordsOf(
        await callTool(boss, "delete_assigned_task", { task_id: randomUUID() }),
      ),
    ).toBe(`task_id: ${NOT_FOUND}`);
  });
});

describe("set_assigned_task_done", () => {
  it("ticks and unticks, and a second tick keeps the first one's day", async () => {
    const { lead, member } = await aTeam();
    const task = await taskFor(member.id, lead.id);
    const tick = (done: boolean) =>
      callTool(member, "set_assigned_task_done", { task_id: task.id, done });
    await tick(true);
    const first = (await read(task.id))?.completedAt;
    expect(first).toBeInstanceOf(Date);
    expect((await tick(true)).isError).toBeFalsy();
    expect((await read(task.id))?.completedAt).toEqual(first);
    await tick(false);
    expect((await read(task.id))?.completedAt).toBeNull();
  });

  it("is not the assigner's to tick", async () => {
    const { lead, member } = await aTeam();
    const task = await taskFor(member.id, lead.id);
    for (const task_id of [task.id, randomUUID()]) {
      const result = await callTool(lead, "set_assigned_task_done", {
        task_id,
        done: true,
      });
      expect([result.isError, wordsOf(result)]).toEqual([
        true,
        `task_id: ${NOT_FOUND}`,
      ]);
    }
    expect((await read(task.id))?.completedAt).toBeNull();
  });
});
