import { beforeEach, describe, expect, it, vi } from "vitest";

import { AVATAR_EMOJIS } from "@/lib/avatar";
import { forgetHits } from "@/lib/mcp/limits";
import { prisma } from "@/lib/prisma";
import type { User } from "@/generated/prisma/client";
import { aPerson, anEmail, callTool, wordsOf } from "@/test/mcp";

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
beforeEach(() => {
  forgetHits();
});

const row = (user: User) =>
  prisma.user.findUniqueOrThrow({
    where: { id: user.id },
    include: { memberships: { include: { department: true } } },
  });
const aDepartment = (name: string, mini = false) =>
  prisma.department.create({ data: { name, mini } });
const messagesOf = async (user: User) =>
  (await prisma.notification.findMany({ where: { userId: user.id } })).map(
    (one) => one.message,
  );
/** Approved, and stopped at the setup page. */
const newcomer = (data: object = {}) =>
  prisma.user.create({
    data: {
      email: anEmail(),
      name: "New Comer",
      approvedAt: new Date(),
      ...data,
    },
  });
/** Signed up and not let in yet. */
const waiting = () =>
  prisma.user.create({ data: { email: anEmail(), name: "Waiting" } });

describe("the profile", () => {
  it("is one's own, and says nothing of how they are paid", async () => {
    const m = await aPerson({ role: "LEAD" });
    const at = new Date();
    await prisma.payrollSubmission.create({
      data: {
        user: { connect: { id: m.id } },
        period: {
          create: {
            year: 2026,
            month: 12,
            startsAt: at,
            endsAt: at,
            filingOpensAt: at,
            filingClosesAt: at,
            remindAt: at,
          },
        },
        baseSalary: 1,
        netTotal: 1,
        paymentMethod: "WISE_USD",
        paymentDetails: { email: "private@test.invalid" },
      },
    });
    const result = await callTool(m, "get_my_profile");
    expect(result.structuredContent).toMatchObject({
      name: "Test Person",
      email: m.email,
      work_phone: "+998 90 000 00 00",
      telegram: "test_person",
      birthday: null,
      departments: [{ role: "lead" }],
    });
    expect(JSON.stringify(result)).not.toMatch(/private|wise/i);
  });

  it("changes what is given and keeps the rest", async () => {
    const m = await aPerson();
    const full = {
      birthday: new Date("1999-04-05T00:00:00Z"),
      linkedin: "linkedin.com/in/test",
      instagram: "test.insta",
    };
    await prisma.user.update({ where: { id: m.id }, data: full });
    const result = await callTool(m, "update_profile", {
      work_phone: "+998 91 111 11 11",
      telegram: "@new_handle",
    });
    expect(wordsOf(result)).toContain("Saved your profile.\nWork phone: ");
    expect(wordsOf(result)).toContain("“+998 91 111 11 11” now.");
    expect(wordsOf(result)).toContain("“new_handle” now.");
    expect(wordsOf(result)).not.toContain("Birthday");
    expect(await row(m)).toMatchObject({
      ...full,
      name: "Test Person",
      workPhone: "+998 91 111 11 11",
      telegramUsername: "new_handle",
    });

    await callTool(m, "update_profile", { instagram: null });
    expect(await row(m)).toMatchObject({ ...full, instagram: null });
    expect(
      wordsOf(await callTool(m, "update_profile", { telegram: "new_handle" })),
    ).toContain("Nothing to change");
  });

  it("needs a birthday that can be one, as the form does", async () => {
    const m = await aPerson();
    // None on file, and the form can't be saved without it.
    expect(
      wordsOf(await callTool(m, "update_profile", { name: "Other" })),
    ).toBe("Name, phone, Telegram and birthday are required.");
    for (const birthday of ["2999-01-01", "1850-01-01", "2001-02-31"])
      expect((await callTool(m, "update_profile", { birthday })).isError).toBe(
        true,
      );
    expect(await row(m)).toMatchObject({ name: "Test Person", birthday: null });
  });
});

describe("animals", () => {
  it("offers the free ones without saying who wears the rest", async () => {
    const [m, other] = [await aPerson(), await aPerson({ name: "Wearer" })];
    const [first, second] = AVATAR_EMOJIS;
    await prisma.user.update({
      where: { id: other.id },
      data: { avatar: first },
    });
    const listed = await callTool(m, "list_animals");
    const { mine, free } = listed.structuredContent as {
      mine: string | null;
      free: string[];
    };
    expect(mine).toBeNull();
    expect(free).not.toContain(first);
    expect(free).toContain(second);
    expect(JSON.stringify(listed)).not.toContain("Wearer");

    const taken = await callTool(m, "set_animal", { emoji: first });
    expect(taken.isError).toBe(true);
    expect(wordsOf(taken)).toContain("just taken");
    expect(
      (await callTool(m, "set_animal", { emoji: "not an animal" })).isError,
    ).toBe(true);
    await callTool(m, "set_animal", { emoji: second });
    expect((await row(m)).avatar).toBe(second);
    expect((await row(other)).avatar).toBe(first);
  });
});

describe("departments", () => {
  it("lists them, joins one as a member and tells its lead", async () => {
    const m = await aPerson({ name: "Joiner" });
    const target = await aDepartment("Design");
    const lead = await aPerson({ role: "LEAD", departmentId: target.id });
    expect(
      (await callTool(m, "list_departments")).structuredContent,
    ).toMatchObject({
      departments: expect.arrayContaining([
        { id: target.id, name: "Design", my_role: null },
      ]),
    });
    const result = await callTool(m, "join_department", {
      department_id: target.id,
    });
    expect(wordsOf(result)).toContain("as a member");
    expect(await messagesOf(lead)).toEqual([
      "Joiner joined Design as a member.",
    ]);
    expect(
      wordsOf(
        await callTool(m, "join_department", { department_id: target.id }),
      ),
    ).toContain("already in");
    expect(await messagesOf(lead)).toHaveLength(1);
    const nowhere = await callTool(m, "join_department", {
      department_id: "nowhere",
    });
    expect([nowhere.isError, wordsOf(nowhere)]).toEqual([
      true,
      "Department not found",
    ]);

    await callTool(m, "leave_department", { department_id: target.id });
    expect((await row(m)).memberships).toHaveLength(1);
    expect(await messagesOf(lead)).toContain("Joiner left Design.");
  });

  it("says so when joining a mini department makes one its lead", async () => {
    const [m, second] = [await aPerson(), await aPerson()];
    const mini = await aDepartment("Book club", true);
    const args = { department_id: mini.id };
    expect(wordsOf(await callTool(m, "join_department", args))).toContain(
      "lead it",
    );
    expect(wordsOf(await callTool(second, "join_department", args))).toContain(
      "as a member",
    );
    const stuck = await callTool(m, "leave_department", args);
    expect(stuck.isError).toBe(true);
    expect(wordsOf(stuck)).toContain("You lead this department");
  });

  it("keeps the last one when two are left at once", async () => {
    const m = await aPerson();
    const [seat] = (await row(m)).memberships;
    const other = await aDepartment("Elsewhere");
    await callTool(m, "join_department", { department_id: other.id });
    const both = await Promise.all(
      [seat.departmentId, other.id].map((department_id) =>
        callTool(m, "leave_department", { department_id }),
      ),
    );
    expect(both.filter((one) => one.isError)).toHaveLength(1);
    expect((await row(m)).memberships).toHaveLength(1);
  });

  it("keeps the last seat, and one that isn't there can't be left", async () => {
    const m = await aPerson();
    const [seat] = (await row(m)).memberships;
    const last = await callTool(m, "leave_department", {
      department_id: seat.departmentId,
    });
    expect(last.isError).toBe(true);
    const other = await aDepartment("Elsewhere");
    expect(
      wordsOf(
        await callTool(m, "leave_department", { department_id: other.id }),
      ),
    ).toBe(
      wordsOf(
        await callTool(m, "leave_department", { department_id: "nowhere" }),
      ),
    );
    expect((await row(m)).memberships).toHaveLength(1);
  });
});

describe("complete_onboarding", () => {
  it("finishes the profile from what is on file and what is given", async () => {
    const m = await newcomer({ workPhone: "+998 90 000 00 00" });
    const target = await aDepartment("Design");
    const club = await aDepartment("Book club", true);
    const input = {
      telegram: "@new_comer",
      birthday: "2000-02-29",
      department_ids: [target.id, club.id],
    };
    const half = await callTool(m, "complete_onboarding", {
      ...input,
      telegram: undefined,
    });
    expect([half.isError, wordsOf(half)]).toEqual([
      true,
      "Please fill in every field.",
    ]);
    const nowhere = await callTool(m, "complete_onboarding", {
      ...input,
      department_ids: ["nowhere"],
    });
    expect(wordsOf(nowhere)).toBe("Pick departments from the list.");

    const result = await callTool(m, "complete_onboarding", input);
    expect(result.isError).toBeUndefined();
    expect(wordsOf(result)).toContain("You joined Book club and Design.");
    expect(wordsOf(result)).toContain("You lead Book club");
    const now = await row(m);
    expect(now).toMatchObject({
      name: "New Comer",
      workPhone: "+998 90 000 00 00",
      telegramUsername: "new_comer",
      birthday: new Date("2000-02-29T00:00:00Z"),
    });
    expect(now.memberships).toHaveLength(2);
    expect(now.memberships).toContainEqual(
      expect.objectContaining({ role: "MEMBER", departmentId: target.id }),
    );
    expect(AVATAR_EMOJIS).toContain(now.avatar);
    expect((await callTool(m, "get_current_goals")).isError).toBeUndefined();
  });

  it("is not a way for somebody already set up to change their seats, nor for somebody waiting", async () => {
    const target = await aDepartment("Design");
    const input = {
      name: "X",
      work_phone: "1",
      telegram: "x",
      birthday: "2000-01-01",
      department_ids: [target.id],
    };
    for (const m of [await aPerson(), await waiting()]) {
      expect((await callTool(m, "complete_onboarding", input)).isError).toBe(
        true,
      );
      expect((await row(m)).name).not.toBe("X");
    }
    expect(
      await prisma.departmentMembership.count({
        where: { departmentId: target.id },
      }),
    ).toBe(0);
  });
});

describe("request_department", () => {
  it("tells the department's lead who is waiting, once", async () => {
    const m = await waiting();
    const target = await aDepartment("Design");
    const lead = await aPerson({ role: "LEAD", departmentId: target.id });
    expect(
      (await callTool(m, "list_departments")).structuredContent,
    ).toMatchObject({ departments: expect.any(Array) });
    for (let n = 0; n < 2; n++) {
      const result = await callTool(m, "request_department", {
        department_id: target.id,
      });
      expect(wordsOf(result)).toContain("You asked to join Design");
    }
    expect(await messagesOf(lead)).toHaveLength(1);
    expect((await row(m)).memberships).toEqual([]);
    expect((await callTool(m, "get_me")).structuredContent).toMatchObject({
      approved: false,
      requested_department: { id: target.id, name: "Design" },
    });
    expect(
      wordsOf(
        await callTool(m, "request_department", { department_id: "nowhere" }),
      ),
    ).toBe("Pick a department from the list.");
  });

  it("is for nobody who is in already, and waiting opens nothing else", async () => {
    const target = await aDepartment("Design");
    const input = { department_id: target.id };
    expect(
      (await callTool(await aPerson(), "request_department", input)).isError,
    ).toBe(true);
    const m = await waiting();
    for (const [tool, args] of [
      ["join_department", input],
      ["get_my_profile", {}],
      ["update_profile", { name: "X" }],
      ["list_animals", {}],
      ["set_animal", { emoji: AVATAR_EMOJIS[0] }],
      ["list_guides", {}],
      ["get_dashboard", {}],
    ] as const)
      expect([tool, (await callTool(m, tool, args)).isError]).toEqual([
        tool,
        true,
      ]);
    expect(await row(m)).toMatchObject({ name: "Waiting", avatar: null });
  });
});
