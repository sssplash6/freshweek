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
import { dayOf, landsIn, usd } from "@/lib/mcp/tools/penalties/money";
import { MAX_PENALTY, PENALTY_LABEL } from "@/lib/penalties";
import { prisma } from "@/lib/prisma";

/** Giving a fine, and taking one back. */

const addFine = defineTool({
  name: "add_fine",
  title: "Fine somebody",
  description:
    "Fines one person an amount in whole US dollars, taken off the next pay request they file. They are notified at once with the amount and the note. Admins may fine anyone, a department lead the members under them and themselves. A lead can't take a fine back: only an admin can. Not for the Monday meeting: marking attendance fines that by itself.",
  group: "penalties",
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
          where: { userId: person_id, issuedById: ctx.user.id, type: "OTHER" },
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
  kind: "destructive",
  input: z.object({ fine_id: id("The fine, from get_fines_ledger.") }).strict(),
  available: ({ facts }) => facts.isAdmin,
  run: async ({ facts }, { fine_id }) => {
    if (!facts.isAdmin) return refused(NOT_FOUND, "fine_id");
    const fine = await prisma.penalty.findUnique({
      where: { id: fine_id },
      select: {
        type: true,
        amount: true,
        note: true,
        createdAt: true,
        user: { select: { name: true, email: true } },
      },
    });
    if (!fine) return refused(NOT_FOUND, "fine_id");
    return fromThrowing(() => deletePenalty(fine_id), {
      refusals: [
        "Not authorized",
        "This fine has been part-paid — undo the payment on /penalties first.",
      ],
      worked: `Cancelled ${nameOf(fine.user)}'s ${usd(fine.amount)} fine of ${dayOf(fine.createdAt)} (${PENALTY_LABEL[fine.type]}${fine.note ? `: ${fine.note}` : ""}). They were notified.`,
    });
  },
});

export const fineTools: AnyTool[] = [addFine, deleteFine];
