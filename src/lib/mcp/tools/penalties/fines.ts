import * as z from "zod";

import { addManualPenalty, deletePenalty } from "@/app/admin/actions";
import {
  defineTool,
  done,
  fromThrowing,
  id,
  NOT_FOUND,
  refused,
  type AnyTool,
} from "@/lib/mcp/define";
import { nameOf, offeredFor, pick } from "@/lib/mcp/tools/people/who";
import { dayOf, landsIn, moneyOf, usd } from "@/lib/mcp/tools/penalties/money";
import { alone } from "@/lib/mcp/turns";
import { MAX_PENALTY, PENALTY_LABEL } from "@/lib/penalties";
import { prisma } from "@/lib/prisma";

/** Giving a fine, and taking one back. */

const addFine = defineTool({
  name: "add_fine",
  title: "Fine somebody",
  description:
    "Fines one person an amount in whole US dollars, taken off the next pay request they file. They are notified at once with the amount and the note. Admins may fine anyone, a department lead the members under them and themselves. A lead can't take a fine back: only an admin can. Not for the Monday meeting: marking attendance fines that by itself.",
  group: "penalties",
  keywords: "penalize penalty punish fine somebody",
  kind: "destructive",
  input: z
    .object({
      person_id: id("Who, from list_people with purpose fine_or_bonus."),
      amount_usd: z
        .number()
        .int()
        .min(1)
        .max(MAX_PENALTY)
        .describe("Whole US dollars."),
      note: z
        .string()
        .trim()
        .max(500)
        .optional()
        .describe("What it is for. The person reads it."),
    })
    .strict(),
  available: async (ctx) => (await offeredFor(ctx, "fine_or_bonus")) !== null,
  run: async (ctx, { person_id, amount_usd, note = "" }) => {
    const [person] = (await pick(ctx, "fine_or_bonus", [person_id])) ?? [];
    if (!person) return refused(NOT_FOUND, "person_id");
    return fromThrowing(() => addManualPenalty(person_id, amount_usd, note), {
      refusals: [
        "Not authorized",
        "Enter a valid fine amount.",
        "User not found",
      ],
      worked: async () => {
        const fine = await prisma.penalty.findFirst({
          // The action says no id. One just like it, given in a browser this
          // very second, would be the same fine for all it is used for.
          where: {
            userId: person_id,
            issuedById: ctx.user.id,
            type: "OTHER",
            amount: amount_usd,
            note: note || null,
          },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        });
        return done(
          `Fined ${person.name} ${usd(amount_usd)}${note ? ` for “${note}”` : ""}. They were notified. ${landsIn()}`,
          { fine_id: fine?.id, person_id, amount_usd },
        );
      },
    });
  },
});

const deleteFine = defineTool({
  name: "delete_fine",
  title: "Cancel a fine",
  description:
    "Cancels one unpaid fine for good and notifies the person. Admins only. An automatic fine (late goals, late daily report, Monday meeting) is waived with it, so the site never raises it again. Refused once anything has been paid on it. If it is on a pay request already filed, that request has to be sent back and filed again before it can be paid.",
  group: "penalties",
  keywords: "cancel waive forgive penalty",
  kind: "destructive",
  input: z.object({ fine_id: id("The fine, from get_fines_ledger.") }).strict(),
  available: ({ facts }) => facts.isAdmin,
  run: async ({ user, facts }, { fine_id }) => {
    if (!facts.isAdmin) return refused(NOT_FOUND, "fine_id");
    const fine = await prisma.penalty.findUnique({
      where: { id: fine_id },
      select: {
        type: true,
        amount: true,
        note: true,
        createdAt: true,
        user: { select: { id: true, name: true, email: true } },
      },
    });
    if (!fine) return refused(NOT_FOUND, "fine_id");
    return alone(user.id, moneyOf(fine.user.id), async () => {
      // The action says nothing about a fine that is gone, so two people
      // cancelling it would both be told that they did.
      if ((await prisma.penalty.count({ where: { id: fine_id } })) === 0)
        return refused("Somebody else has just cancelled that fine.");
      return fromThrowing(() => deletePenalty(fine_id), {
        refusals: [
          "Not authorized",
          "This fine has been part-paid — undo the payment on /penalties first.",
        ],
        worked: `Cancelled ${nameOf(fine.user)}'s ${usd(fine.amount)} fine of ${dayOf(fine.createdAt)} (${PENALTY_LABEL[fine.type]}${fine.note ? `: ${fine.note}` : ""}). They were notified.`,
      });
    });
  },
});

export const fineTools: AnyTool[] = [addFine, deleteFine];
