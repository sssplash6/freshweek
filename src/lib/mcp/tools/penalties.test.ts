import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { done, NOT_FOUND } from "@/lib/mcp/define";
import { forgetHits } from "@/lib/mcp/limits";
import { anAdmin, aTeam, noticesOf } from "@/lib/mcp/tools/people/fixtures";
import { moneyOf } from "@/lib/mcp/tools/penalties/money";
import { alone } from "@/lib/mcp/turns";
import { prisma } from "@/lib/prisma";
import { aPerson, callTool, wordsOf } from "@/test/mcp";
import type { Prisma } from "@/generated/prisma/client";

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
beforeEach(() => {
  forgetHits();
});

const fined = (
  userId: string,
  amount: number,
  data: Partial<Prisma.PenaltyUncheckedCreateInput> = {},
) =>
  prisma.penalty.create({ data: { userId, amount, type: "OTHER", ...data } });
const given = (userId: string, amount: number, note?: string) =>
  prisma.bonus.create({ data: { userId, amount, note } });
const penalty = (id: string) => prisma.penalty.findUnique({ where: { id } });

/** A pay request that has paid something out. */
const aPayRequest = (userId: string) => {
  const at = new Date();
  return prisma.payrollSubmission.create({
    data: {
      user: { connect: { id: userId } },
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
};

describe("get_my_fines_and_bonuses", () => {
  it("is what one owes, has paid and was given, and nobody else's", async () => {
    const { lead, member } = await aTeam();
    await fined(member.id, 40, { paidAmount: 15, note: "Lost the key" });
    await fined(member.id, 5, {
      createdAt: new Date("2026-01-05"),
      note: "Long ago",
    });
    await fined(member.id, 10, { paidAmount: 10, paidAt: new Date() });
    await given(member.id, 100, "Great launch");
    await fined(lead.id, 77, { note: "The lead's" });
    const result = await callTool(member, "get_my_fines_and_bonuses");
    expect(result.structuredContent).toMatchObject({
      owed_usd: 30,
      owed_this_week_usd: 25,
      paid_so_far_usd: 25,
      unpaid_fines: {
        total: 2,
        items: [
          {
            note: "Lost the key",
            fine_usd: 40,
            paid_usd: 15,
            owed_usd: 25,
            this_week: true,
          },
          { note: "Long ago", owed_usd: 5, this_week: false },
        ],
      },
      bonuses_usd: 100,
      bonuses: { items: [{ amount_usd: 100, note: "Great launch" }] },
    });
    expect(JSON.stringify(result)).not.toContain("The lead's");
  });
});

describe("get_penalty_policy", () => {
  it("is the written policy, without the page's styling", async () => {
    const result = await callTool(await aPerson(), "get_penalty_policy");
    const { policy } = result.structuredContent as { policy: object[] };
    expect(policy.length).toBeGreaterThan(0);
    for (const part of policy)
      expect(Object.keys(part).sort()).toEqual(
        expect.arrayContaining(["applies_to", "rules", "title"]),
      );
    expect(JSON.stringify(result)).not.toMatch(/bg-|text-|border-/);
  });
});

describe("add_fine", () => {
  it("names the person, the money and the month", async () => {
    const { lead, member } = await aTeam();
    const result = await callTool(lead, "add_fine", {
      person_id: member.id,
      amount_usd: 40,
      note: "Broken laptop",
    });
    const words = wordsOf(result);
    expect(words).toContain("Fined Member $40 USD");
    expect(words).toMatch(/pay request for [A-Z][a-z]+ \d{4}/);
    const fine = await prisma.penalty.findFirstOrThrow();
    expect(fine).toMatchObject({
      userId: member.id,
      issuedById: lead.id,
      amount: 40,
      note: "Broken laptop",
      type: "OTHER",
    });
    expect(result.structuredContent).toMatchObject({ fine_id: fine.id });
    expect((await noticesOf(member.id))[0]).toContain("$40");
  });

  it("lets a lead fine themselves, as the site does, and an admin anyone", async () => {
    const { lead } = await aTeam();
    const boss = await anAdmin();
    for (const who of [lead, boss])
      expect(
        (
          await callTool(who, "add_fine", {
            person_id: lead.id,
            amount_usd: 1,
          })
        ).isError,
      ).toBeFalsy();
  });

  it("takes whole dollars only", async () => {
    const boss = await anAdmin();
    for (const amount_usd of [0, -5, 1.5, 100_000_001, "20"])
      expect(
        (await callTool(boss, "add_fine", { person_id: boss.id, amount_usd }))
          .isError,
      ).toBe(true);
    expect(await prisma.penalty.count()).toBe(0);
  });
});

describe("whom a lead may fine or reward", () => {
  it("ends at their department, in the words for nobody at all", async () => {
    const { lead } = await aTeam();
    const other = await aTeam();
    for (const tool of ["add_fine", "add_bonus"])
      for (const person_id of [other.member.id, randomUUID()]) {
        const result = await callTool(lead, tool, { person_id, amount_usd: 9 });
        expect([result.isError, wordsOf(result)]).toEqual([
          true,
          `person_id: ${NOT_FOUND}`,
        ]);
      }
    const bonus = await given(other.member.id, 50);
    for (const bonus_id of [bonus.id, randomUUID()]) {
      const edited = await callTool(lead, "edit_bonus", {
        bonus_id,
        amount_usd: 1,
      });
      const removed = await callTool(lead, "delete_bonus", { bonus_id });
      for (const result of [edited, removed])
        expect([result.isError, wordsOf(result)]).toEqual([
          true,
          `bonus_id: ${NOT_FOUND}`,
        ]);
    }
    expect(await prisma.penalty.count()).toBe(0);
    expect(await prisma.bonus.findMany()).toMatchObject([{ amount: 50 }]);
  });

  it("is nobody for a plain member, themselves included", async () => {
    const { member } = await aTeam();
    const bonus = await given(member.id, 50);
    const calls = [
      ["add_fine", { person_id: member.id, amount_usd: 1 }],
      ["add_bonus", { person_id: member.id, amount_usd: 1000 }],
      ["edit_bonus", { bonus_id: bonus.id, amount_usd: 1000 }],
      ["delete_bonus", { bonus_id: bonus.id }],
    ] as const;
    for (const [tool, args] of calls)
      expect((await callTool(member, tool, args)).isError).toBe(true);
    expect(await prisma.bonus.findMany()).toMatchObject([{ amount: 50 }]);
  });
});

describe("a bonus", () => {
  it("is given, corrected in part, and removed", async () => {
    const { lead, member } = await aTeam();
    const added = await callTool(lead, "add_bonus", {
      person_id: member.id,
      amount_usd: 150,
      note: "Great launch",
    });
    expect(wordsOf(added)).toContain("Gave Member a $150 USD bonus");
    expect(wordsOf(added)).toMatch(/pay request for [A-Z][a-z]+ \d{4}/);
    const { bonus_id } = added.structuredContent as { bonus_id: string };
    const now = () => prisma.bonus.findUnique({ where: { id: bonus_id } });

    const edited = await callTool(lead, "edit_bonus", {
      bonus_id,
      amount_usd: 200,
    });
    expect(wordsOf(edited)).toMatch(/Member's.*\$200 USD now, not \$150 USD/);
    expect(await now()).toMatchObject({ amount: 200, note: "Great launch" });
    await callTool(lead, "edit_bonus", { bonus_id, note: null });
    expect(await now()).toMatchObject({ amount: 200, note: null });
    const told = (await noticesOf(member.id)).length;
    expect(
      (
        await callTool(lead, "edit_bonus", {
          bonus_id,
          amount_usd: 200,
          note: null,
        })
      ).isError,
    ).toBe(true);
    expect(await noticesOf(member.id)).toHaveLength(told);

    const removed = await callTool(lead, "delete_bonus", { bonus_id });
    expect(wordsOf(removed)).toContain("Member's $200 USD bonus");
    expect(await now()).toBeNull();
  });

  it("waits for a payment in progress, and is not changed after it", async () => {
    const { lead, member } = await aTeam();
    for (const [tool, change] of [
      ["edit_bonus", { amount_usd: 90 }],
      ["delete_bonus", {}],
    ] as const) {
      const { id: bonus_id } = await given(member.id, 60);
      const request = await prisma.payrollSubmission.findFirst();
      const { id: payrollSubmissionId } =
        request ?? (await aPayRequest(member.id));
      let pay: (() => void) | undefined;
      const payment = alone(lead.id, moneyOf(member.id), async () => {
        await new Promise<void>((resolve) => (pay = resolve));
        await prisma.bonus.update({
          where: { id: bonus_id },
          data: { payrollSubmissionId },
        });
        return done("Paid.");
      });
      await vi.waitUntil(() => pay, { interval: 1 });
      const changed = callTool(lead, tool, { bonus_id, ...change });
      await new Promise((resolve) => setTimeout(resolve, 150));
      pay?.();
      await payment;
      expect(wordsOf(await changed)).toContain("already paid out");
      expect(
        await prisma.bonus.findUnique({ where: { id: bonus_id } }),
      ).toMatchObject({ amount: 60 });
    }
  });

  it("can't be touched once payroll has paid it", async () => {
    const { lead, member } = await aTeam();
    const { id: bonus_id } = await prisma.bonus.create({
      data: {
        userId: member.id,
        amount: 60,
        payrollSubmissionId: (await aPayRequest(member.id)).id,
      },
    });
    for (const [tool, args] of [
      ["edit_bonus", { bonus_id, amount_usd: 70 }],
      ["delete_bonus", { bonus_id }],
    ] as const) {
      const result = await callTool(lead, tool, args);
      expect(result.isError).toBe(true);
      expect(wordsOf(result)).toContain("already paid out");
    }
    expect(await prisma.bonus.findMany()).toMatchObject([{ amount: 60 }]);
  });
});

describe("the ledger and its settlements", () => {
  it("previews, settles oldest first, shows the receipt and takes it back", async () => {
    const boss = await anAdmin();
    const { member } = await aTeam();
    const old = await fined(member.id, 20, {
      createdAt: new Date("2026-11-02"),
    });
    const recent = await fined(member.id, 30);
    const person_id = member.id;

    expect(
      (await callTool(boss, "get_fines_ledger")).structuredContent,
    ).toMatchObject({
      team_owes_usd: 50,
      people: [
        {
          person_id,
          owed_usd: 50,
          fines: { items: [{ id: old.id }, { id: recent.id }] },
        },
      ],
    });

    const preview = await callTool(boss, "preview_settlement", {
      person_id,
      amount_usd: 25,
    });
    expect(preview.structuredContent).toMatchObject({
      name: "Member",
      amount_usd: 25,
      owed_after_usd: 25,
      fines_cleared: 1,
      fines: [
        { id: old.id, would_pay_usd: 20, clears: true },
        { id: recent.id, would_pay_usd: 5, left_usd: 25, clears: false },
      ],
    });
    expect((await penalty(old.id))?.paidAmount).toBe(0);

    const settled = await callTool(boss, "settle_fines", {
      person_id,
      amount_usd: 25,
    });
    expect(wordsOf(settled)).toContain("$25 USD");
    expect(wordsOf(settled)).toContain("Member");
    expect(wordsOf(settled)).toContain("$25 USD is still owed");
    expect(await penalty(old.id)).toMatchObject({ paidAmount: 20 });
    expect(await penalty(recent.id)).toMatchObject({ paidAmount: 5 });
    const { batch_id } = settled.structuredContent as { batch_id: string };

    expect(
      (
        await callTool(boss, "get_fines_ledger", {
          view: "settled",
          person_id,
        })
      ).structuredContent,
    ).toMatchObject({
      person: {
        paid_usd: 25,
        still_owed_usd: 25,
        settlements: {
          items: [{ batch_id, amount_usd: 25, can_be_undone: true }],
        },
      },
    });

    const undone = await callTool(boss, "undo_settlement", { batch_id });
    expect(wordsOf(undone)).toContain("Member owes the $25 USD");
    expect(wordsOf(undone)).toContain("2 fines");
    expect(await penalty(old.id)).toMatchObject({
      paidAmount: 0,
      paidAt: null,
    });
    expect(
      wordsOf(await callTool(boss, "undo_settlement", { batch_id: "gone" })),
    ).toBe(`batch_id: ${NOT_FOUND}`);
  });

  it("settles one fine and leaves the older alone", async () => {
    const boss = await anAdmin();
    const { member } = await aTeam();
    const old = await fined(member.id, 20, {
      createdAt: new Date("2026-11-02"),
    });
    const recent = await fined(member.id, 30);
    const settle = (args: object) => callTool(boss, "settle_fines", args);
    expect(
      (await settle({ fine_id: recent.id, amount_usd: 30 })).isError,
    ).toBeFalsy();
    expect((await penalty(recent.id))?.paidAt).toBeInstanceOf(Date);
    expect((await penalty(old.id))?.paidAmount).toBe(0);
    expect(
      wordsOf(await settle({ fine_id: recent.id, amount_usd: 1 })),
    ).toContain("already settled");
  });

  it("never records less than it was told, or guesses whose fines", async () => {
    const boss = await anAdmin();
    const { member } = await aTeam();
    const fine = await fined(member.id, 20);
    for (const args of [
      { person_id: member.id, amount_usd: 21 },
      { person_id: member.id, fine_id: fine.id, amount_usd: 5 },
      { amount_usd: 5 },
      { person_id: randomUUID(), amount_usd: 5 },
      { fine_id: randomUUID(), amount_usd: 5 },
    ])
      expect((await callTool(boss, "settle_fines", args)).isError).toBe(true);
    expect(await prisma.finePayment.count()).toBe(0);
  });

  it("won't undo a deduction payroll made", async () => {
    const boss = await anAdmin();
    const { member } = await aTeam();
    const fine = await fined(member.id, 20, {
      paidAmount: 20,
      paidAt: new Date(),
    });
    await prisma.finePayment.create({
      data: {
        penaltyId: fine.id,
        amount: 20,
        batchId: "pay-batch",
        source: "PAYROLL",
      },
    });
    const result = await callTool(boss, "undo_settlement", {
      batch_id: "pay-batch",
    });
    expect(result.isError).toBe(true);
    expect(wordsOf(result)).toContain("processed pay request");
    expect((await penalty(fine.id))?.paidAmount).toBe(20);
    expect(
      (
        await callTool(boss, "get_fines_ledger", {
          view: "settled",
          person_id: member.id,
        })
      ).structuredContent,
    ).toMatchObject({
      person: {
        settlements: { items: [{ from_payroll: true, can_be_undone: false }] },
      },
    });
  });
});

describe("two admins at one person's fines at the same moment", () => {
  it("each undo their own settlement, and all of it is owed again", async () => {
    const [one, two] = [await anAdmin("One"), await anAdmin("Two")];
    const { member } = await aTeam();
    const fine = await fined(member.id, 40);
    const batches: string[] = [];
    for (const boss of [one, two]) {
      const { structuredContent } = await callTool(boss, "settle_fines", {
        fine_id: fine.id,
        amount_usd: 10,
      });
      batches.push((structuredContent as { batch_id: string }).batch_id);
    }
    expect((await penalty(fine.id))?.paidAmount).toBe(20);
    const undone = await Promise.all([
      callTool(one, "undo_settlement", { batch_id: batches[0] }),
      callTool(two, "undo_settlement", { batch_id: batches[1] }),
    ]);
    expect(undone.map((result) => result.isError)).toEqual([
      undefined,
      undefined,
    ]);
    expect((await penalty(fine.id))?.paidAmount).toBe(0);
    expect(await prisma.finePayment.count()).toBe(0);
  });

  it("don't both say they undid or cancelled the same one", async () => {
    const [one, two] = [await anAdmin("One"), await anAdmin("Two")];
    const { member } = await aTeam();
    const fine = await fined(member.id, 40);
    const { structuredContent } = await callTool(one, "settle_fines", {
      person_id: member.id,
      amount_usd: 10,
    });
    const { batch_id } = structuredContent as { batch_id: string };
    for (const [tool, args] of [
      ["undo_settlement", { batch_id }],
      ["delete_fine", { fine_id: fine.id }],
    ] as const) {
      const both = await Promise.all([
        callTool(one, tool, args),
        callTool(two, tool, args),
      ]);
      expect(
        both.filter((result) => result.isError),
        tool,
      ).toHaveLength(1);
    }
    expect(
      (await noticesOf(member.id)).filter((n) => /cancelled/.test(n)),
    ).toHaveLength(1);
  });

  it("record no more than is owed between them", async () => {
    const [one, two] = [await anAdmin("One"), await anAdmin("Two")];
    const { member } = await aTeam();
    await fined(member.id, 30);
    const both = await Promise.all(
      [one, two].map((boss) =>
        callTool(boss, "settle_fines", {
          person_id: member.id,
          amount_usd: 20,
        }),
      ),
    );
    expect(both.map(wordsOf).sort()).toEqual([
      expect.stringContaining("Recorded $20 USD"),
      "amount_usd: Only $10 USD is owed, so no more can be settled.",
    ]);
    const { _sum } = await prisma.finePayment.aggregate({
      _sum: { amount: true },
    });
    expect(_sum.amount).toBe(20);
  });
});

describe("several fines and bonuses in one go", () => {
  it("each come back with their own id", async () => {
    const { lead, member } = await aTeam();
    const answers = await Promise.all(
      [5, 6, 7].flatMap((amount_usd) =>
        ["add_fine", "add_bonus"].map((tool) =>
          callTool(lead, tool, { person_id: member.id, amount_usd }),
        ),
      ),
    );
    for (const { structuredContent } of answers) {
      const { fine_id, bonus_id, amount_usd } = structuredContent as {
        fine_id?: string;
        bonus_id?: string;
        amount_usd: number;
      };
      const row = fine_id
        ? await penalty(fine_id)
        : await prisma.bonus.findUnique({ where: { id: bonus_id } });
      expect(row?.amount).toBe(amount_usd);
    }
  });
});

describe("delete_fine", () => {
  it("cancels one, and waives an automatic one for good", async () => {
    const boss = await anAdmin();
    const { member } = await aTeam();
    const late = await fined(member.id, 20, { type: "LATE_SUBMISSION" });
    const result = await callTool(boss, "delete_fine", { fine_id: late.id });
    expect(wordsOf(result)).toContain("Cancelled Member's $20 USD fine");
    expect(await penalty(late.id)).toBeNull();
    expect(
      await prisma.fineWaiver.count({ where: { userId: member.id } }),
    ).toBe(1);
    expect(await noticesOf(member.id)).toHaveLength(1);
  });

  it("refuses one with money on it, and one that isn't there", async () => {
    const boss = await anAdmin();
    const { member } = await aTeam();
    const part = await fined(member.id, 20, { paidAmount: 5 });
    const remove = async (fine_id: string) =>
      wordsOf(await callTool(boss, "delete_fine", { fine_id }));
    expect(await remove(part.id)).toContain("part-paid");
    expect(await remove(randomUUID())).toBe(`fine_id: ${NOT_FOUND}`);
    expect(await penalty(part.id)).not.toBeNull();
  });
});

it("keeps the ledger and everything done to it from a lead", async () => {
  const { lead, member } = await aTeam();
  const fine = await fined(member.id, 20, { note: "Between us" });
  const target = { person_id: member.id, amount_usd: 5 };
  for (const [tool, args] of [
    ["get_fines_ledger", {}],
    ["preview_settlement", target],
    ["settle_fines", target],
    ["undo_settlement", { batch_id: "any" }],
    ["delete_fine", { fine_id: fine.id }],
  ] as const) {
    const result = await callTool(lead, tool, args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("Between us");
  }
  expect(await penalty(fine.id)).toMatchObject({ paidAmount: 0 });
});
