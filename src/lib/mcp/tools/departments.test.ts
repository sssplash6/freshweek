import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetHits } from "@/lib/mcp/limits";
import { structure } from "@/lib/mcp/tools/departments/structure";
import { prisma } from "@/lib/prisma";
import { anEmail, aPerson, callTool, wordsOf } from "@/test/mcp";
import type { User } from "@/generated/prisma/client";

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
beforeEach(forgetHits);
afterEach(() => {
  vi.unstubAllEnvs();
});

const NOT_THERE = "nothing with that id";
const NOT_THEIRS = "Your account doesn't have this on FreshWeek.";

async function anAdmin(): Promise<User> {
  const email = anEmail();
  vi.stubEnv("ADMIN_EMAILS", email);
  return aPerson({ name: "Ada Admin", email });
}

const aDepartment = (name: string, mini = false) =>
  prisma.department.create({ data: { name, mini } });

const aSignup = (name: string, email = anEmail()) =>
  prisma.user.create({ data: { name, email } });

const seat = (user: User, departmentId: string) =>
  prisma.departmentMembership.findUnique({
    where: { userId_departmentId: { userId: user.id, departmentId } },
  });
const exists = async (user: User) =>
  (await prisma.user.count({ where: { id: user.id } })) === 1;
const noticesOf = async (user: User) =>
  (await prisma.notification.findMany({ where: { userId: user.id } })).map(
    (n) => n.message,
  );

type Row = Record<string, unknown> & { name: string };

describe("get_my_department_panel", () => {
  it("shows a lead their own people, in counts, and not a fellow lead's bonuses", async () => {
    const [mine, other] = [
      await aDepartment("Mine"),
      await aDepartment("Other"),
    ];
    const lead = await aPerson({
      name: "Lee",
      role: "LEAD",
      departmentId: mine.id,
    });
    const peer = await aPerson({
      name: "Pat Peer",
      role: "LEAD",
      departmentId: mine.id,
    });
    const member = await aPerson({ name: "Mel", departmentId: mine.id });
    const stranger = await aPerson({ name: "Sue", departmentId: other.id });
    await prisma.bonus.createMany({
      data: [
        { userId: member.id, amount: 30, note: "Well done" },
        { userId: peer.id, amount: 990, note: "Peer secret" },
      ],
    });
    await prisma.week.create({
      data: {
        userId: member.id,
        startDate: new Date("2026-01-05"),
        endDate: new Date("2026-01-11"),
        isCurrent: true,
        goals: {
          create: { title: "Goal title", position: 0, manualPercent: 60 },
        },
      },
    });

    const result = await callTool(lead, "get_my_department_panel");
    const people = result.structuredContent!.people as Row[];
    expect(people.map((p) => p.name)).toEqual(["Lee", "Pat Peer", "Mel"]);
    expect(people[2]).toMatchObject({
      goals_this_week: 1,
      percent_done: 60,
      bonuses: [{ amount_usd: 30 }],
      may_assign: true,
      may_remove: true,
      may_delete_account: true,
    });
    expect(people[1]).toMatchObject({
      may_assign: false,
      may_fine_and_reward: false,
      may_remove: false,
      may_delete_account: false,
    });
    for (const hidden of ["Goal title", "Peer secret", stranger.name!, "990"])
      expect(wordsOf(result)).not.toContain(hidden);

    const theirs = await callTool(lead, "get_my_department_panel", {
      department_id: other.id,
    });
    expect(wordsOf(theirs)).toContain(NOT_THERE);
    expect(
      wordsOf(
        await callTool(lead, "get_my_department_panel", {
          department_id: "none",
        }),
      ),
    ).toBe(wordsOf(theirs));
    expect(wordsOf(await callTool(member, "get_my_department_panel"))).toBe(
      NOT_THEIRS,
    );
  });
});

describe("a lead's own roster", () => {
  it("is added to and taken from only by who leads it", async () => {
    const [mine, other] = [
      await aDepartment("Mine"),
      await aDepartment("Other"),
    ];
    const lead = await aPerson({ role: "LEAD", departmentId: mine.id });
    const person = await aPerson({ name: "Sue", departmentId: other.id });
    const add = (user: User, person_id: string, department_id: string) =>
      callTool(user, "add_department_member", { person_id, department_id });
    const remove = (user: User, person_id: string, department_id: string) =>
      callTool(user, "remove_department_member", { person_id, department_id });

    const theirs = wordsOf(await add(lead, lead.id, other.id));
    expect(theirs).toContain(NOT_THERE);
    expect(wordsOf(await add(lead, lead.id, "none"))).toBe(theirs);
    expect(wordsOf(await remove(lead, person.id, other.id))).toBe(theirs);
    expect(wordsOf(await add(person, person.id, mine.id))).toBe(NOT_THEIRS);
    expect(await seat(lead, other.id)).toBeNull();

    expect(wordsOf(await add(lead, person.id, mine.id))).toContain("Added Sue");
    expect(await seat(person, mine.id)).toMatchObject({ role: "MEMBER" });
    expect(wordsOf(await add(lead, person.id, mine.id))).toContain("already");
    expect(wordsOf(await remove(lead, person.id, mine.id))).toContain(
      "Took Sue",
    );
    expect(await noticesOf(person)).toHaveLength(2);

    // Nobody who hasn't been let in, and no lead's seat.
    const waiting = await aSignup("New Person");
    expect(wordsOf(await add(lead, waiting.id, mine.id))).toContain(
      "Approve their sign-up first",
    );
    const own = await remove(lead, lead.id, mine.id);
    expect([own.isError, wordsOf(own)]).toEqual([
      true,
      expect.stringContaining("lead seat"),
    ]);
    expect(await seat(lead, mine.id)).not.toBeNull();
  });
});

describe("delete_member_account", () => {
  const remove = (user: User, target: User, name = target.name!) =>
    callTool(user, "delete_member_account", { person_id: target.id, name });

  it("lets a lead delete only somebody who is wholly theirs", async () => {
    const [mine, other, mini] = [
      await aDepartment("Mine"),
      await aDepartment("Other"),
      await aDepartment("Alumni", true),
    ];
    const lead = await aPerson({ role: "LEAD", departmentId: mine.id });
    const member = await aPerson({ name: "Mel", departmentId: mine.id });
    const shared = await aPerson({ name: "Both", departmentId: mine.id });
    await prisma.departmentMembership.create({
      data: { userId: shared.id, departmentId: other.id },
    });
    const stranger = await aPerson({ name: "Sue", departmentId: other.id });

    const refusal = await remove(lead, shared);
    expect([refusal.isError, wordsOf(refusal)]).toEqual([
      true,
      expect.stringContaining("whose every department you lead"),
    ]);
    const theirs = wordsOf(await remove(lead, stranger));
    expect(theirs).toContain(NOT_THERE);
    expect(
      wordsOf(
        await callTool(lead, "delete_member_account", {
          person_id: "none",
          name: "Sue",
        }),
      ),
    ).toBe(theirs);
    expect((await remove(lead, lead)).isError).toBe(true);

    // The right id with somebody else's name is somebody else.
    expect(wordsOf(await remove(lead, member, "Sue"))).toContain(
      "belongs to Mel",
    );
    expect(await exists(member)).toBe(true);
    expect(wordsOf(await remove(lead, member, " mel "))).toContain("Deleted");
    expect(await exists(member)).toBe(false);

    // Whoever joined a mini department first got that seat by themselves.
    const head = await aPerson({ role: "LEAD", departmentId: mini.id });
    const alumnus = await aPerson({ departmentId: mini.id });
    expect(wordsOf(await remove(head, alumnus))).toBe(NOT_THEIRS);
    for (const user of [lead, shared, stranger, alumnus])
      expect(await exists(user)).toBe(true);
  });

  it("first says what goes with it, and deletes nothing", async () => {
    const boss = await anAdmin();
    const home = await aDepartment("Home");
    const lead = await aPerson({
      name: "Lee",
      role: "LEAD",
      departmentId: home.id,
    });
    await prisma.penalty.create({
      data: { userId: lead.id, amount: 40, paidAmount: 15, type: "OTHER" },
    });
    await prisma.bonus.create({ data: { userId: lead.id, amount: 5 } });
    const what =
      "1 fine, $25 of it still owed; 1 bonus; the only lead Home has";
    const first = await remove(boss, lead);
    expect(first.isError).toBe(true);
    expect(wordsOf(first)).toContain("Nothing was deleted yet");
    expect(wordsOf(first)).toContain(what);
    expect(await exists(lead)).toBe(true);
    const second = await callTool(boss, "delete_member_account", {
      person_id: lead.id,
      name: "Lee",
      delete_records: true,
    });
    expect(wordsOf(second)).toContain(`everything in it: ${what}.`);
    expect(await exists(lead)).toBe(false);
  });

  it("lets an admin delete anyone but themselves, and a lead never an admin", async () => {
    const boss = await anAdmin();
    const [seatOfBoss] = await prisma.departmentMembership.findMany({
      where: { userId: boss.id },
    });
    const lead = await aPerson({
      name: "Lee",
      role: "LEAD",
      departmentId: seatOfBoss.departmentId,
    });
    expect((await remove(lead, boss)).isError).toBe(true);
    expect(wordsOf(await remove(boss, boss))).toContain("your own account");
    expect(await exists(boss)).toBe(true);
    expect(
      wordsOf(
        await callTool(boss, "delete_member_account", {
          person_id: lead.id,
          name: "Lee",
          delete_records: true,
        }),
      ),
    ).toContain("Deleted");
    expect(await exists(lead)).toBe(false);
  });
});

describe("sign-ups", () => {
  it("are seen and let in by admins and leads of full departments", async () => {
    const [mine, mini] = [
      await aDepartment("Mine"),
      await aDepartment("Alumni", true),
    ];
    const lead = await aPerson({ role: "LEAD", departmentId: mine.id });
    const head = await aPerson({ role: "LEAD", departmentId: mini.id });
    const member = await aPerson({ departmentId: mine.id });
    const joiner = await aSignup("New Person");
    await prisma.user.update({
      where: { id: joiner.id },
      data: { requestedDepartmentId: mine.id },
    });
    await aSignup("Unnamed");

    const list = await callTool(lead, "list_pending_signups");
    expect(list.structuredContent!.signups).toMatchObject([
      { name: "New Person", department: "Mine", for_my_department: true },
      { name: "Unnamed", department: null, for_my_department: false },
    ]);
    const args = { person_id: joiner.id };
    for (const user of [head, member]) {
      expect(wordsOf(await callTool(user, "list_pending_signups"))).toBe(
        NOT_THEIRS,
      );
      expect(wordsOf(await callTool(user, "approve_signup", args))).toBe(
        NOT_THEIRS,
      );
    }
    expect(wordsOf(await callTool(lead, "approve_signup", args))).toContain(
      "Approved New Person",
    );
    expect(
      await prisma.user.findUniqueOrThrow({ where: { id: joiner.id } }),
    ).toMatchObject({ approvedById: lead.id, approvedAt: expect.any(Date) });
    expect(wordsOf(await callTool(lead, "approve_signup", args))).toContain(
      "already",
    );
    expect(await noticesOf(joiner)).toHaveLength(1);
    expect(
      wordsOf(await callTool(lead, "approve_signup", { person_id: "none" })),
    ).toContain(NOT_THERE);
  });

  it("are turned away only by an admin, by name, and only while they wait", async () => {
    const boss = await anAdmin();
    const lead = await aPerson({ name: "Lee", role: "LEAD" });
    const joiner = await aSignup("New Person");
    const colleague = await aSignup(
      "Work Mate",
      `${anEmail().split("@")[0]}@freshman.academy`,
    );
    const reject = (user: User, target: User, name = target.name!) =>
      callTool(user, "reject_signup", { person_id: target.id, name });

    expect(wordsOf(await reject(lead, joiner))).toBe(NOT_THEIRS);
    expect(wordsOf(await reject(boss, joiner, "Someone"))).toContain(
      "belongs to New Person",
    );
    expect(wordsOf(await reject(boss, lead))).toContain("already approved");
    expect(wordsOf(await reject(boss, colleague))).toContain("company account");
    for (const user of [joiner, lead, colleague])
      expect(await exists(user)).toBe(true);

    expect(wordsOf(await reject(boss, joiner))).toContain("Turned away");
    expect(await exists(joiner)).toBe(false);
  });
});

describe("the departments themselves", () => {
  it("are an admin's to change, and not a lead's, in their own either", async () => {
    const mine = await aDepartment("Mine");
    const lead = await aPerson({ role: "LEAD", departmentId: mine.id });
    const member = await aPerson({ departmentId: mine.id });
    const person = { person_id: member.id, department_id: mine.id };
    const args: Record<string, object> = {
      get_departments_overview: {},
      create_department: { name: "New" },
      rename_department: { department_id: mine.id, new_name: "Ours" },
      set_department_mini: { department_id: mine.id, mini: true },
      delete_department: { department_id: mine.id, name: "Mine" },
      add_department_membership: person,
      set_department_role: { ...person, role: "lead" },
      remove_department_membership: person,
    };
    for (const tool of structure)
      expect([
        tool.name,
        wordsOf(await callTool(lead, tool.name, args[tool.name])),
      ]).toEqual([tool.name, NOT_THEIRS]);
    expect(await prisma.department.findMany()).toEqual([mine]);
    expect(await seat(member, mine.id)).toMatchObject({ role: "MEMBER" });
  });

  it("are listed with their people, and searched by both names", async () => {
    const boss = await anAdmin();
    const sales = await aDepartment("Sales");
    await aPerson({ name: "Sam Seller", departmentId: sales.id });
    await aDepartment("Design");
    await aSignup("Nowhere Yet");
    const ask = (args: object = {}) =>
      callTool(boss, "get_departments_overview", args);
    expect((await ask()).structuredContent).toMatchObject({
      total: 3,
      without_department: [{ name: "Nowhere Yet" }],
    });
    expect((await ask({ search: "seller" })).structuredContent).toMatchObject({
      total: 1,
      departments: [
        { name: "Sales", people: [{ name: "Sam Seller", role: "member" }] },
      ],
      without_department: [],
    });
  });

  it("are made, renamed and deleted, one of each name", async () => {
    const boss = await anAdmin();
    const made = await callTool(boss, "create_department", {
      name: " Student   Care ",
    });
    const { department_id } = made.structuredContent as {
      department_id: string;
    };
    expect(
      await prisma.department.findUniqueOrThrow({
        where: { id: department_id },
      }),
    ).toMatchObject({ name: "Student Care", mini: false });
    expect(
      wordsOf(
        await callTool(boss, "create_department", { name: "student care" }),
      ),
    ).toContain('"Student Care" already exists.');

    const other = await aDepartment("Sales");
    const rename = (department_id: string, new_name: string) =>
      callTool(boss, "rename_department", { department_id, new_name });
    expect(wordsOf(await rename(other.id, "STUDENT CARE"))).toContain(
      "already exists",
    );
    expect(wordsOf(await rename("none", "Anything"))).toContain(NOT_THERE);
    expect(wordsOf(await rename(other.id, "sales"))).toContain("Renamed");

    const only = await aPerson({ name: "Solo", departmentId: other.id });
    const remove = (name: string) =>
      callTool(boss, "delete_department", { department_id: other.id, name });
    expect((await remove("Student Care")).isError).toBe(true);
    expect(await prisma.department.count({ where: { id: other.id } })).toBe(1);
    expect(wordsOf(await remove("Sales"))).toContain(
      "Now in no department: Solo.",
    );
    expect(await exists(only)).toBe(true);
    expect(await prisma.department.count({ where: { id: other.id } })).toBe(0);
  });

  it("are made once when two admins ask at the same moment", async () => {
    const [one, two] = [await anAdmin(), await anAdmin()];
    vi.stubEnv("ADMIN_EMAILS", `${one.email},${two.email}`);
    const both = await Promise.all(
      [one, two].map((boss) =>
        callTool(boss, "create_department", { name: "Twice" }),
      ),
    );
    const words = both.map(wordsOf);
    expect(words).toContainEqual(
      expect.stringContaining("Created the department Twice."),
    );
    expect(words).toContainEqual(
      expect.stringContaining('"Twice" already exists.'),
    );
    expect(await prisma.department.count({ where: { name: "Twice" } })).toBe(1);
  });

  it("never gives or takes the name that opens the content plan", async () => {
    const boss = await anAdmin();
    const [marketing, sales] = [
      await aDepartment("Marketing"),
      await aDepartment("Sales"),
    ];
    const rename = (department_id: string, new_name: string) =>
      callTool(boss, "rename_department", { department_id, new_name });
    expect((await rename(marketing.id, "Media")).isError).toBe(true);
    await prisma.department.delete({ where: { id: marketing.id } });
    expect((await rename(sales.id, "marketing")).isError).toBe(true);
    expect(
      await prisma.department.findUniqueOrThrow({ where: { id: sales.id } }),
    ).toMatchObject({ name: "Sales" });
  });

  it("give and take seats and the lead's role, and tell the person", async () => {
    const boss = await anAdmin();
    const dept = await aDepartment("Sales");
    const person = await aPerson({ name: "Sam" });
    const args = { person_id: person.id, department_id: dept.id };
    const role = (role: string) =>
      callTool(boss, "set_department_role", { ...args, role });

    // Being made lead of a department one isn't in would be a seat nobody gave.
    expect((await role("lead")).isError).toBe(true);
    await callTool(boss, "add_department_membership", args);
    expect(await seat(person, dept.id)).toMatchObject({ role: "MEMBER" });
    expect(wordsOf(await role("lead"))).toContain("now a lead of Sales");
    // Adding somebody who is there already never takes the lead away.
    expect(
      wordsOf(await callTool(boss, "add_department_membership", args)),
    ).toContain("already");
    expect(await seat(person, dept.id)).toMatchObject({ role: "LEAD" });
    expect(wordsOf(await role("lead"))).toContain("Nothing was changed");
    expect(wordsOf(await role("member"))).toContain("Sales has no lead now.");
    // Straight back again is a change like any other, not a repeat.
    expect(wordsOf(await role("lead"))).toContain("now a lead of Sales");

    const remove = () => callTool(boss, "remove_department_membership", args);
    expect(wordsOf(await remove())).toContain("Took Sam out of Sales");
    expect(await seat(person, dept.id)).toBeNull();
    expect(wordsOf(await remove())).toContain("Nothing was changed");
    expect(await noticesOf(person)).toHaveLength(5);
    expect(
      wordsOf(
        await callTool(boss, "remove_department_membership", {
          ...args,
          person_id: "none",
        }),
      ),
    ).toContain(NOT_THERE);
  });

  it("turn mini and full again, and tell the lead", async () => {
    const boss = await anAdmin();
    const dept = await aDepartment("Alumni");
    const head = await aPerson({ role: "LEAD", departmentId: dept.id });
    const mini = (mini: boolean) =>
      callTool(boss, "set_department_mini", { department_id: dept.id, mini });
    expect(wordsOf(await mini(true))).toContain("Its lead was notified.");
    expect(wordsOf(await mini(true))).toContain("Nothing was changed");
    expect(
      await prisma.department.findUniqueOrThrow({ where: { id: dept.id } }),
    ).toMatchObject({ mini: true });
    expect(await noticesOf(head)).toHaveLength(1);
  });
});
