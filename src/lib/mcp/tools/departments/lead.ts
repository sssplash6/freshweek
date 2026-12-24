import * as z from "zod";

import {
  addDepartmentMember,
  deleteMemberAccount,
  removeDepartmentMember,
} from "@/app/department/actions";
import { ledDepartments, panelWeek } from "@/lib/departmentPanel";
import { canDeleteAccount, manageableUserIds } from "@/lib/manage";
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
  departmentById,
  nameOf,
  personById,
  runs,
  seatOf,
  unknownDepartment,
  unknownPerson,
  wrongName,
} from "@/lib/mcp/tools/departments/lookup";
import { weekPercent } from "@/lib/progress";

/** What a department's lead does with the people in it. */

const leads = async ({ facts }: ToolContext) =>
  (await facts.leadOf()).length > 0;

const getMyDepartmentPanel = defineTool({
  name: "get_my_department_panel",
  title: "See the department I lead",
  description:
    "The people in the departments the signed-in person leads: how many goals they have this week and percent done, when they submitted, fines owed, open assigned tasks, their latest bonuses, and what the signed-in person may do to each. Counts only, not the goals themselves.",
  group: "departments",
  kind: "read",
  input: z
    .object({
      department_id: id("Only this one of their departments.").optional(),
      ...paging(100, 30),
    })
    .strict(),
  available: leads,
  run: async ({ user, facts }, { department_id, ...page }) => {
    const all = await ledDepartments(user.id);
    const shown = department_id
      ? all.filter((d) => d.id === department_id)
      : all;
    if (shown.length === 0) return unknownDepartment();

    const [assigns, money, ledIds] = await Promise.all([
      facts.manages(),
      manageableUserIds(user, { allowSelf: true }),
      facts.leadsWithPowers(),
    ]);
    const rows = shown.flatMap((d) =>
      d.memberships.map((seat) => ({ department: d, ...seat })),
    );
    const { items, ...rest } = pageOf(rows, page);
    return data({
      departments: shown.map((d) => ({
        id: d.id,
        name: d.name,
        mini_department: d.mini,
        people: d.memberships.length,
      })),
      people: items.map(({ department, role, user: u }) => {
        const week = panelWeek(u);
        const mayReward = money === "all" || money.has(u.id);
        return {
          person_id: u.id,
          name: nameOf(u),
          department_id: department.id,
          department: department.name,
          role: role === "LEAD" ? "lead" : "member",
          is_me: u.id === user.id,
          goals_this_week: week?.goals.length ?? 0,
          percent_done: week ? weekPercent(week.goals) : 0,
          submitted_at: week?.submittedAt ?? null,
          fines_owed_usd: u.penalties.reduce(
            (sum, p) => sum + (p.amount - p.paidAmount),
            0,
          ),
          open_assigned_tasks: u.assignedTasks.length,
          may_assign: assigns === "all" || assigns.has(u.id),
          may_fine_and_reward: mayReward,
          may_remove: role !== "LEAD" && u.id !== user.id,
          may_delete_account: canDeleteAccount(user, ledIds, {
            id: u.id,
            email: u.email,
            seats: u.memberships,
          }),
          // The page lists them under its Bonus button, which only the people
          // one may reward have. A fellow lead's are none of theirs.
          ...(mayReward && {
            bonuses: u.bonuses.map((b) => ({
              id: b.id,
              amount_usd: b.amount,
              note: b.note,
              at: b.createdAt,
              paid_out: b.payrollSubmissionId !== null,
            })),
          }),
        };
      }),
      ...rest,
    });
  },
});

const addMember = defineTool({
  name: "add_department_member",
  title: "Add someone to my department",
  description:
    "Puts an approved colleague into a department the signed-in person leads, as a member. They are notified. Its leads may then assign to, fine and reward them. Their other departments stay. Only an admin can make someone a lead.",
  group: "departments",
  kind: "destructive",
  idempotent: true,
  input: z
    .object({
      person_id: id("Who, from list_people."),
      department_id: id("Which one, from get_my_department_panel."),
    })
    .strict(),
  available: leads,
  run: async (ctx, { person_id, department_id }) => {
    if (!(await runs(ctx, department_id))) return unknownDepartment();
    const [department, person, seat] = await Promise.all([
      departmentById(department_id),
      personById(person_id),
      seatOf(person_id, department_id),
    ]);
    if (!department) return unknownDepartment();
    if (!person) return unknownPerson();
    const who = nameOf(person);
    if (seat)
      return done(
        `${who} is in ${department.name} already. Nothing was changed.`,
      );
    return fromThrowing(() => addDepartmentMember(person_id, department_id), {
      refusals: [
        "Not authorized",
        "Approve their sign-up first — they're not in yet.",
      ],
      worked: `Added ${who} to ${department.name} as a member. They were notified.`,
    });
  },
});

const removeMember = defineTool({
  name: "remove_department_member",
  title: "Take someone out of my department",
  description:
    "Takes a member out of a department the signed-in person leads. They are notified and keep their account and other departments; with none left, they have to pick one before they can go on. Not for a lead's seat, which only an admin can move.",
  group: "departments",
  kind: "destructive",
  idempotent: true,
  input: z
    .object({
      person_id: id("Who, from get_my_department_panel."),
      department_id: id("Which one, from get_my_department_panel."),
    })
    .strict(),
  available: leads,
  run: async (ctx, { person_id, department_id }) => {
    if (!(await runs(ctx, department_id))) return unknownDepartment();
    const [department, person, seat] = await Promise.all([
      departmentById(department_id),
      personById(person_id),
      seatOf(person_id, department_id),
    ]);
    if (!department) return unknownDepartment();
    if (!person || !seat) return unknownPerson();
    const last = person.memberships.length === 1;
    return fromThrowing(
      () => removeDepartmentMember(person_id, department_id),
      {
        refusals: [
          "Not authorized",
          "That's a lead seat — only an admin can move it, on the Departments page.",
        ],
        worked: `Took ${nameOf(person)} out of ${department.name}. They were notified.${last ? " It was their only department, so they have to pick one before they can go on." : ""}`,
      },
    );
  },
});

const deleteAccount = defineTool({
  name: "delete_member_account",
  title: "Delete someone's account",
  description:
    "Deletes a person's whole FreshWeek account for good: goals, weeks, fines, bonuses and pay requests with their history. It can't be undone, and they are not told. Admins may delete anyone but themselves; a lead only a plain member whose every department they lead. For a change of teams, take them out of the department instead.",
  group: "departments",
  kind: "destructive",
  input: z
    .object({
      person_id: id("Who, from list_people or get_my_department_panel."),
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
  available: async ({ facts }) =>
    facts.isAdmin || (await facts.leadsWithPowers()).size > 0,
  run: async ({ user, facts }, { person_id, name }) => {
    if (person_id === user.id)
      return refused("You can't delete your own account.", "person_id");
    const target = await personById(person_id);
    // A lead is told why not only about somebody on their own panel.
    const led = new Set((await facts.leadOf()).map((s) => s.departmentId));
    if (
      !target ||
      !(
        facts.isAdmin || target.memberships.some((s) => led.has(s.departmentId))
      )
    )
      return unknownPerson();
    const who = nameOf(target);
    const allowed = canDeleteAccount(user, await facts.leadsWithPowers(), {
      ...target,
      seats: target.memberships,
    });
    const wrong = allowed ? wrongName(name, who) : null;
    if (wrong) return wrong;
    return fromThrowing(() => deleteMemberAccount(person_id), {
      refusals: [
        "You can only delete someone whose every department you lead. Remove them from yours instead, or ask an admin.",
      ],
      worked: `Deleted the account of ${who}${target.email && target.email !== who ? ` (${target.email})` : ""} and everything in it.`,
    });
  },
});

export const lead: AnyTool[] = [
  getMyDepartmentPanel,
  addMember,
  removeMember,
  deleteAccount,
];
