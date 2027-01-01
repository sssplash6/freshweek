import * as z from "zod";

import { fineLedger, finedPeople } from "@/app/penalties/ledger";
import { POLICY, POLICY_EXCEPTIONS } from "@/app/penalties/policy";
import { reconcileDailyReportFines } from "@/lib/dailyReportFines";
import {
  data,
  defineTool,
  id,
  NOT_FOUND,
  pageOf,
  paging,
  refused,
  type AnyTool,
} from "@/lib/mcp/define";
import { dayOf, fineRow } from "@/lib/mcp/tools/penalties/money";
import { finesView, ownBonuses, ownPenalties } from "@/lib/ownMoney";
import { PENALTY_LABEL } from "@/lib/penalties";
import { reconcileSubmissionFines } from "@/lib/submissionFines";
import { getWeekBounds } from "@/lib/weeks";

/** Reading fines and bonuses: one's own, the written policy, and everybody's for an admin. */

const getMine = defineTool({
  name: "get_my_fines_and_bonuses",
  title: "My fines and bonuses",
  description:
    "The signed-in person's own unpaid fines, with what is left on each, how much they have paid off in all, and every bonus they were given. US dollars; fines and bonuses are never set off against each other. As opening the dashboard does, it first brings their own deadline fines up to date, which can add one for a deadline already missed.",
  group: "penalties",
  keywords: "owe why was I fined rewards penalties",
  kind: "read",
  input: z
    .object({
      ...paging(30, 20),
    })
    .strict(),
  available: ({ facts }) => facts.onboarded(),
  run: async ({ user }, page) => {
    const userId = user.id;
    // Best-effort, as on the dashboard: figures a sweep behind beat none.
    await reconcileSubmissionFines({ userId }).catch(() => {});
    await reconcileDailyReportFines({ userId }).catch(() => {});
    const [penalties, bonuses] = await Promise.all([
      ownPenalties(userId),
      ownBonuses(userId),
    ]);
    const view = finesView(penalties, getWeekBounds(new Date()));
    const row =
      (this_week: boolean) => (fine: (typeof view.weekPenalties)[number]) => ({
        reason: fine.label,
        note: fine.note,
        date: dayOf(fine.at),
        this_week,
        fine_usd: fine.fullAmount,
        paid_usd: fine.paidAmount,
        owed_usd: fine.amount,
      });
    const fines = pageOf(
      [
        ...view.weekPenalties.map(row(true)),
        ...view.earlierPenalties.map(row(false)),
      ],
      page,
    );
    const given = pageOf(bonuses, page);
    return data({
      owed_usd: view.outstandingTotal,
      owed_this_week_usd: view.weekPenaltyTotal,
      paid_so_far_usd: view.paidTotal,
      unpaid_fines: fines,
      bonuses_usd: bonuses.reduce((sum, one) => sum + one.amount, 0),
      bonuses: {
        ...given,
        items: given.items.map((one) => ({
          amount_usd: one.amount,
          note: one.note,
          date: dayOf(one.createdAt),
        })),
      },
    });
  },
});

const getPolicy = defineTool({
  name: "get_penalty_policy",
  title: "Penalty policy",
  description:
    "The company's written penalty policy as the Penalties page shows it: what is fined, how much and who it applies to. It is the policy, not what anybody was actually fined.",
  group: "penalties",
  keywords: "rules",
  kind: "read",
  input: z.object({}).strict(),
  available: () => true,
  run: async () =>
    data({
      policy: POLICY.map((part) => ({
        title: part.title,
        applies_to: part.scope,
        rules: part.rows.map((row) => ({
          what: row.label,
          penalty: row.amount,
        })),
        note: part.note,
      })),
      exceptions: POLICY_EXCEPTIONS,
    }),
});

/** How much of each person is shown while listing everybody. */
const BRIEF = 5;

const getLedger = defineTool({
  name: "get_fines_ledger",
  title: "Fines ledger",
  description:
    "Admins only. view owed: who owes fines, the most first, each unpaid fine with its id, oldest first. view settled: who has paid, with each settlement's batch_id, what it went to and whether it can be undone. US dollars. Everybody is listed with a few entries each; give person_id for all of one person's.",
  group: "penalties",
  keywords: "who was fined unpaid debt",
  kind: "read",
  input: z
    .object({
      view: z
        .enum(["owed", "settled"])
        .default("owed")
        .describe("Unpaid fines, or money already recorded against fines."),
      person_id: id("One person, from this list or list_people.").optional(),
      ...paging(50, 15),
    })
    .strict(),
  available: ({ facts }) => facts.isAdmin,
  run: async ({ facts }, { view, person_id, limit, offset }) => {
    if (!facts.isAdmin) return refused(NOT_FOUND);
    const people = await finedPeople(person_id ? { id: person_id } : {});
    if (person_id && people.length === 0)
      return refused(NOT_FOUND, "person_id");
    const ledger = fineLedger(people);
    const page = { limit, offset };
    const few = { limit: BRIEF, offset: 0 };

    const owed = (row: (typeof ledger.rows)[number], part: typeof page) => ({
      person_id: row.id,
      name: row.name,
      department: row.department,
      owed_usd: row.outstanding,
      part_paid_usd: row.partPaid,
      fines: pageOf(row.fines.map(fineRow), part),
    });
    const settled = (
      row: (typeof ledger.archiveRows)[number],
      part: typeof page,
    ) => ({
      person_id: row.id,
      name: row.name,
      department: row.department,
      paid_usd: row.paid,
      fines_cleared: row.clearedCount,
      still_owed_usd: row.stillOwed,
      settlements: pageOf(
        row.receipts.map((receipt) => ({
          batch_id: receipt.batchId,
          date: dayOf(receipt.at),
          amount_usd: receipt.amount,
          from_payroll: receipt.viaPayroll,
          can_be_undone: !receipt.viaPayroll,
          went_to: receipt.lines.map((line) => ({
            reason: PENALTY_LABEL[line.type],
            note: line.note,
            paid_usd: line.amount,
            fine_usd: line.fineAmount,
            cleared: line.cleared,
          })),
        })),
        part,
      ),
    });

    if (person_id) {
      const row =
        view === "owed"
          ? ledger.rows.map((one) => owed(one, page))[0]
          : ledger.archiveRows.map((one) => settled(one, page))[0];
      return data({
        view,
        person: row ?? null,
        ...(row
          ? {}
          : {
              name: people[0].name ?? people[0].email,
              nothing: view === "owed" ? "Owes nothing." : "Has paid nothing.",
            }),
      });
    }
    const { items, ...rest } =
      view === "owed"
        ? pageOf(
            ledger.rows.map((one) => owed(one, few)),
            page,
          )
        : pageOf(
            ledger.archiveRows.map((one) => settled(one, few)),
            page,
          );
    return data({
      view,
      team_owes_usd: ledger.grandOutstanding,
      team_has_paid_usd: ledger.grandPaid,
      people: items,
      ...rest,
    });
  },
});

export const ledgerTools: AnyTool[] = [getMine, getPolicy, getLedger];
