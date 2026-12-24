import * as z from "zod";

import {
  settleAmount,
  settleFineAmount,
  undoSettlement,
} from "@/app/admin/actions";
import { fineLedger, finedPeople } from "@/app/penalties/ledger";
import {
  data,
  defineTool,
  done,
  fromThrowing,
  id,
  NOT_FOUND,
  refused,
  type AnyTool,
  type ToolResult,
} from "@/lib/mcp/define";
import { nameOf } from "@/lib/mcp/tools/people/who";
import { dayOf, fineRow, moneyOf, usd } from "@/lib/mcp/tools/penalties/money";
import { alone } from "@/lib/mcp/turns";
import { MAX_PENALTY } from "@/lib/penalties";
import { prisma } from "@/lib/prisma";
import { allocateSettlement, totalOwed } from "@/lib/settlement";

/** Recording money cut from a salary against fines, and undoing that. Admins only. */

const target = {
  person_id: id(
    "Against everything this person owes, oldest fine first. Give this or fine_id.",
  ).optional(),
  fine_id: id(
    "Against this one fine only, from get_fines_ledger. Give this or person_id.",
  ).optional(),
};
const amount = z.number().int().min(1).max(MAX_PENALTY);

type Open = {
  person: { id: string; name: string };
  /** Unpaid and in scope, oldest first: the order a payment is applied in. */
  fines: ReturnType<typeof fineLedger>["rows"][number]["fines"];
  owed: number;
};

/** The fines a settlement would reach, or the refusal in its place. */
async function openFines(
  isAdmin: boolean,
  { person_id, fine_id }: { person_id?: string; fine_id?: string },
): Promise<Open | ToolResult> {
  if ((person_id === undefined) === (fine_id === undefined))
    return refused("Give either person_id or fine_id, and not both.");
  const field = person_id ? "person_id" : "fine_id";
  if (!isAdmin) return refused(NOT_FOUND, field);
  const people = await finedPeople(
    person_id ? { id: person_id } : { penalties: { some: { id: fine_id } } },
  );
  if (people.length === 0) return refused(NOT_FOUND, field);
  const fines = (fineLedger(people).rows[0]?.fines ?? []).filter(
    (fine) => fine_id === undefined || fine.id === fine_id,
  );
  const person = { id: people[0].id, name: nameOf(people[0]) };
  if (fines.length === 0)
    return refused(
      fine_id
        ? `That fine of ${person.name}'s is already settled.`
        : `${person.name} owes nothing.`,
      field,
    );
  return { person, fines, owed: totalOwed(fines) };
}

const tooMuch = (owed: number) =>
  refused(
    `Only ${usd(owed)} is owed, so no more can be settled.`,
    "amount_usd",
  );

const previewSettlement = defineTool({
  name: "preview_settlement",
  title: "Preview a settlement",
  description:
    "Admins only. What settle_fines would do with an amount, changing nothing: which fines it reaches, oldest first, which it clears and what is left owing. US dollars.",
  group: "penalties",
  kind: "read",
  input: z
    .object({
      ...target,
      amount_usd: amount
        .optional()
        .describe("Whole US dollars. Leave out for everything owed."),
    })
    .strict(),
  available: ({ facts }) => facts.isAdmin,
  run: async ({ facts }, { amount_usd, ...given }) => {
    const open = await openFines(facts.isAdmin, given);
    if ("content" in open) return open;
    if (amount_usd !== undefined && amount_usd > open.owed)
      return tooMuch(open.owed);
    const plan = allocateSettlement(open.fines, amount_usd ?? open.owed);
    const reached = plan.allocations.flatMap((part, i) =>
      part.pay > 0
        ? [
            {
              ...fineRow(open.fines[i]),
              would_pay_usd: part.pay,
              left_usd: part.owedAfter,
              clears: part.clears,
            },
          ]
        : [],
    );
    return data({
      person_id: open.person.id,
      name: open.person.name,
      amount_usd: plan.applied,
      owed_before_usd: plan.owedBefore,
      owed_after_usd: plan.owedAfter,
      fines_cleared: plan.cleared,
      fines_reached: reached.length,
      fines: reached.slice(0, 50),
    });
  },
});

const settleFines = defineTool({
  name: "settle_fines",
  title: "Settle fines",
  description:
    "Records that an amount in whole US dollars was cut from a person's salary and puts it against their unpaid fines, oldest first, or against one fine. Admins only. It moves no money itself, but tells the person the amount was deducted from their salary, so do it only when it was. Not for fines a pay request takes off: paying that settles them. undo_settlement takes it back.",
  group: "penalties",
  keywords: "deduct from salary",
  kind: "destructive",
  input: z
    .object({
      ...target,
      amount_usd: amount.describe(
        "Whole US dollars that were deducted, no more than is owed.",
      ),
    })
    .strict(),
  available: ({ facts }) => facts.isAdmin,
  run: async ({ user, facts }, { amount_usd, ...given }) => {
    const found = await openFines(facts.isAdmin, given);
    if ("content" in found) return found;
    const { person } = found;
    return alone(user.id, moneyOf(person.id), async () => {
      const open = await openFines(facts.isAdmin, given);
      if ("content" in open) return open;
      // The action would quietly take less. Then the figure said to have been cut
      // from the salary and the one recorded would differ, and nobody would know.
      if (amount_usd > open.owed) return tooMuch(open.owed);
      return fromThrowing(
        () =>
          given.fine_id
            ? settleFineAmount(given.fine_id, amount_usd)
            : settleAmount(person.id, amount_usd),
        {
          refusals: [
            "Not authorized",
            "Enter a valid amount to settle.",
            "Fine not found",
            "These fines changed while you were settling — reload and try again.",
          ],
          worked: async ({ applied, cleared, outstanding }) => {
            if (applied === 0)
              return refused(`${person.name} owes nothing any more.`);
            const receipt = await prisma.finePayment.findFirst({
              where: {
                penalty: { userId: person.id },
                recordedById: user.id,
                source: "MANUAL",
              },
              orderBy: { createdAt: "desc" },
              select: { batchId: true },
            });
            // Somebody took a fine away on the website at the same moment.
            const less =
              applied === amount_usd
                ? ""
                : ` That is less than the ${usd(amount_usd)} asked for: no more was owed by then.`;
            return done(
              `Recorded ${usd(applied)} as deducted from ${person.name}'s salary, on ${dayOf(new Date())}.${less} ${cleared} ${cleared === 1 ? "fine is" : "fines are"} cleared and ${outstanding > 0 ? `${usd(outstanding)} is still owed` : "nothing is owed any more"}. They were notified.`,
              {
                batch_id: receipt?.batchId,
                person_id: person.id,
                amount_usd: applied,
                fines_cleared: cleared,
                still_owed_usd: outstanding,
              },
            );
          },
        },
      );
    });
  },
});

const undo = defineTool({
  name: "undo_settlement",
  title: "Undo a settlement",
  description:
    "Takes back one recorded settlement: every fine it paid owes that money again, and the record of the payment is gone. Admins only. The person is not told, so tell them if it matters. A deduction made by a paid pay request can't be undone here.",
  group: "penalties",
  keywords: "take back salary deduction reverse",
  kind: "destructive",
  input: z
    .object({
      batch_id: id(
        "The settlement, from settle_fines or get_fines_ledger with view settled.",
      ),
    })
    .strict(),
  available: ({ facts }) => facts.isAdmin,
  run: async ({ user, facts }, { batch_id }) => {
    if (!facts.isAdmin) return refused(NOT_FOUND, "batch_id");
    const paymentsOf = () =>
      prisma.finePayment.findMany({
        where: { batchId: batch_id },
        select: {
          amount: true,
          penaltyId: true,
          createdAt: true,
          penalty: {
            select: { user: { select: { id: true, name: true, email: true } } },
          },
        },
      });
    const [first] = await paymentsOf();
    if (!first) return refused(NOT_FOUND, "batch_id");
    const person = first.penalty.user;
    return alone(user.id, moneyOf(person.id), async () => {
      const payments = await paymentsOf();
      // The action says nothing about a settlement that is gone already.
      if (payments.length === 0)
        return refused("Somebody else has just undone that settlement.");
      const total = payments.reduce((sum, one) => sum + one.amount, 0);
      const fines = new Set(payments.map((one) => one.penaltyId)).size;
      return fromThrowing(() => undoSettlement(batch_id), {
        refusals: [
          "Not authorized",
          "This deduction came from a processed pay request — it can't be undone here.",
        ],
        worked: `Undone: ${nameOf(person)} owes the ${usd(total)} settled on ${dayOf(first.createdAt)} again, on ${fines} ${fines === 1 ? "fine" : "fines"}. They were not told.`,
      });
    });
  },
});

export const settlementTools: AnyTool[] = [
  previewSettlement,
  settleFines,
  undo,
];
