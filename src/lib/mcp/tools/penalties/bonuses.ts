import * as z from "zod";

import { addBonus, deleteBonus, editBonus } from "@/app/admin/actions";
import type { ToolContext } from "@/lib/mcp/context";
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
import { dayOf, landsIn, staysOn, usd } from "@/lib/mcp/tools/penalties/money";
import { MAX_PENALTY } from "@/lib/penalties";
import { prisma } from "@/lib/prisma";

/** Giving a bonus, and correcting one until payroll has paid it out. */

const GONE = "That bonus is gone.";
const PAID_OUT =
  "This bonus was already paid out through payroll — it can't be changed.";

const amount = z.number().int().min(1).max(MAX_PENALTY);
const note = z.string().trim().max(500);
const bonusId = id(
  "The bonus, from get_my_department_panel, or for an admin from admin_list_people with person_id, or admin_list_logs.",
);
const available = async (ctx: ToolContext) =>
  (await offeredFor(ctx, "fine_or_bonus")) !== null;

/** A bonus of somebody this person may reward, or null. */
async function bonusFor(ctx: ToolContext, bonus_id: string) {
  const offered = await offeredFor(ctx, "fine_or_bonus");
  if (offered === null) return null;
  return prisma.bonus.findFirst({
    where: { id: bonus_id, user: offered },
    select: {
      amount: true,
      note: true,
      createdAt: true,
      user: { select: { name: true, email: true } },
    },
  });
}

const giveBonus = defineTool({
  name: "add_bonus",
  title: "Give a bonus",
  description:
    "Gives one person a bonus in whole US dollars: real money, paid with the next pay request they file. They are notified at once with the amount and the note. Admins may reward anyone, a department lead the members under them and themselves.",
  group: "penalties",
  keywords: "give reward",
  kind: "destructive",
  input: z
    .object({
      person_id: id("Who, from list_people with purpose fine_or_bonus."),
      amount_usd: amount.describe("Whole US dollars."),
      note: note.optional().describe("What it is for. The person reads it."),
    })
    .strict(),
  available,
  run: async (ctx, { person_id, amount_usd, note = "" }) => {
    const [person] = (await pick(ctx, "fine_or_bonus", [person_id])) ?? [];
    if (!person) return refused(NOT_FOUND, "person_id");
    return fromThrowing(() => addBonus(person_id, amount_usd, note), {
      refusals: [
        "Not authorized",
        "Enter a valid bonus amount.",
        "User not found",
      ],
      worked: async () => {
        const bonus = await prisma.bonus.findFirst({
          // The action says no id. One just like it, given in a browser this
          // very second, would be the same bonus for all it is used for.
          where: {
            userId: person_id,
            issuedById: ctx.user.id,
            amount: amount_usd,
            note: note || null,
          },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        });
        return done(
          `Gave ${person.name} a ${usd(amount_usd)} bonus${note ? ` for “${note}”` : ""}. They were notified. ${landsIn()}`,
          { bonus_id: bonus?.id, person_id, amount_usd },
        );
      },
    });
  },
});

const changeBonus = defineTool({
  name: "edit_bonus",
  title: "Correct a bonus",
  description:
    "Changes the amount (whole US dollars) or the note of a bonus not yet paid out. A field left out stays as it is. The person is notified. The same people may do it as may give it, whoever gave it. If the bonus is on a pay request already filed, a new amount means that request has to be sent back and filed again before it can be paid.",
  group: "penalties",
  kind: "destructive",
  input: z
    .object({
      bonus_id: bonusId,
      amount_usd: amount.optional().describe("New amount, whole US dollars."),
      note: note.nullable().optional().describe("New note. null removes it."),
    })
    .strict(),
  available,
  run: async (ctx, { bonus_id, ...given }) => {
    const bonus = await bonusFor(ctx, bonus_id);
    if (!bonus) return refused(NOT_FOUND, "bonus_id");
    const amount_usd = given.amount_usd ?? bonus.amount;
    const words =
      (given.note === undefined ? bonus.note : given.note?.trim()) || null;
    if (amount_usd === bonus.amount && words === bonus.note)
      return refused("That's how the bonus already is, so nothing was sent.");
    return fromThrowing(() => editBonus(bonus_id, amount_usd, words ?? ""), {
      refusals: [
        GONE,
        "Not authorized",
        PAID_OUT,
        "Enter a valid bonus amount.",
      ],
      worked: () =>
        done(
          `${nameOf(bonus.user)}'s bonus of ${dayOf(bonus.createdAt)} is ${amount_usd === bonus.amount ? `still ${usd(amount_usd)}` : `${usd(amount_usd)} now, not ${usd(bonus.amount)}`}, ${words ? `with the note “${words}”` : "without a note"}. They were notified.${amount_usd === bonus.amount ? "" : ` ${staysOn()}`}`,
          { bonus_id, amount_usd, note: words },
        ),
    });
  },
});

const removeBonus = defineTool({
  name: "delete_bonus",
  title: "Remove a bonus",
  description:
    "Removes a bonus not yet paid out, for good, and notifies the person. The same people may do it as may give it, whoever gave it. If it is on a pay request already filed, that request has to be sent back and filed again before it can be paid.",
  group: "penalties",
  kind: "destructive",
  input: z.object({ bonus_id: bonusId }).strict(),
  available,
  run: async (ctx, { bonus_id }) => {
    const bonus = await bonusFor(ctx, bonus_id);
    if (!bonus) return refused(NOT_FOUND, "bonus_id");
    return fromThrowing(() => deleteBonus(bonus_id), {
      refusals: ["Not authorized", PAID_OUT],
      worked: `Removed ${nameOf(bonus.user)}'s ${usd(bonus.amount)} bonus of ${dayOf(bonus.createdAt)}${bonus.note ? ` (${bonus.note})` : ""}. They were notified.`,
    });
  },
});

export const bonusTools: AnyTool[] = [giveBonus, changeBonus, removeBonus];
