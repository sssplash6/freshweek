import * as z from "zod";

import { approveSignup, rejectSignup } from "@/app/department/actions";
import { isCompanyEmail } from "@/lib/company";
import {
  data,
  defineTool,
  done,
  fromThrowing,
  id,
  pageOf,
  paging,
  refused,
  type AnyTool,
} from "@/lib/mcp/define";
import type { ToolContext } from "@/lib/mcp/context";
import {
  nameOf,
  personById,
  unknownPerson,
  wrongName,
} from "@/lib/mcp/tools/departments/lookup";
import { pendingSignups } from "@/lib/pendingSignups";

/** Letting new people onto FreshWeek, or turning them away. */

/**
 * Who reviews sign-ups: admins and the leads of full departments, as
 * `requireReviewer` asks (app/department/actions.ts). A mini department's head
 * is whoever joined first, so that seat lets nobody in.
 */
const reviews = async ({ facts }: ToolContext) =>
  facts.isAdmin || (await facts.leadsWithPowers()).size > 0;

const listPendingSignups = defineTool({
  name: "list_pending_signups",
  title: "List sign-ups waiting for approval",
  description:
    "People who signed up and wait to be let in, oldest first, with the department each says they are joining. For admins and leads of full departments, who all see the whole queue. already_has_access is a company account that is in already.",
  group: "departments",
  keywords: "new employee waiting",
  kind: "read",
  input: z.object({ ...paging(100, 50) }).strict(),
  available: reviews,
  run: async ({ facts }, page) => {
    const [waiting, mine] = await Promise.all([
      pendingSignups(),
      facts.leadsWithPowers(),
    ]);
    const { items, ...rest } = pageOf(waiting, page);
    return data({
      signups: items.map((u) => ({
        person_id: u.id,
        name: nameOf(u),
        email: u.email,
        signed_up_at: u.createdAt,
        department: u.requestedDepartment?.name ?? null,
        for_my_department:
          u.requestedDepartment !== null && mine.has(u.requestedDepartment.id),
        already_has_access: isCompanyEmail(u.email),
      })),
      ...rest,
    });
  },
});

const approve = defineTool({
  name: "approve_signup",
  title: "Approve a sign-up",
  description:
    "Lets somebody waiting onto FreshWeek, whichever department they named. They are notified, and pick a department and fill in their profile next. For admins and leads of full departments. It opens the company's site to that account and there is no un-approve: check the name and email first.",
  group: "departments",
  keywords: "let new employee in accept join",
  kind: "destructive",
  idempotent: true,
  input: z
    .object({ person_id: id("Who, from list_pending_signups.") })
    .strict(),
  available: reviews,
  run: async (_ctx, { person_id }) => {
    const target = await personById(person_id);
    if (!target) return unknownPerson();
    const who = nameOf(target);
    if (target.approvedAt)
      return done(`${who} was approved already. Nothing was changed.`);
    return fromThrowing(() => approveSignup(person_id), {
      refusals: ["Not authorized", "That account is gone."],
      worked: () =>
        done(`Approved ${who}. They were notified.`, {
          person_id,
          name: who,
          email: target.email,
        }),
    });
  },
});

const reject = defineTool({
  name: "reject_signup",
  title: "Turn away a sign-up",
  description:
    "Admins only. Deletes the account of somebody still waiting for approval. It can't be undone, and they are not told; if they sign in again a new request appears. Never for somebody already approved.",
  group: "departments",
  kind: "destructive",
  input: z
    .object({
      person_id: id("Who, from list_pending_signups."),
      name: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .describe(
          "Their name as listed there, to be sure it is the right one.",
        ),
    })
    .strict(),
  available: ({ facts }) => facts.isAdmin,
  run: async (_ctx, { person_id, name }) => {
    const target = await personById(person_id);
    if (!target) return unknownPerson();
    const who = nameOf(target);
    // Company accounts are in on sight (lib/approval.ts), stamped or not, so
    // turning one away would delete a colleague's work.
    if (!target.approvedAt && isCompanyEmail(target.email))
      return refused(
        `${who} has a company account and can use FreshWeek already, so this isn't a stranger to turn away. If the account really has to go, use delete_member_account.`,
        "person_id",
      );
    const wrong = target.approvedAt ? null : wrongName(name, who);
    if (wrong) return wrong;
    return fromThrowing(() => rejectSignup(person_id), {
      refusals: [
        "Only an admin can remove a sign-up.",
        "This account is already approved. Delete it from the admin panel or its lead's department page.",
      ],
      worked: `Turned away ${who}${target.email && target.email !== who ? ` (${target.email})` : ""}: the account was deleted.`,
    });
  },
});

export const signups: AnyTool[] = [listPendingSignups, approve, reject];
