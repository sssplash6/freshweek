import * as z from "zod";

import {
  addMembership,
  createDepartment,
  deleteDepartment,
  removeMembership,
  renameDepartment,
  setDepartmentMini,
  setMembershipRole,
} from "@/app/departments/actions";
import { departmentsOverview } from "@/lib/departmentsOverview";
import { MARKETING_DEPARTMENT } from "@/lib/marketing";
import {
  data,
  defineTool,
  done,
  fromThrowing,
  id,
  pageOf,
  paging,
  refused,
  siteUrl,
  type AnyTool,
} from "@/lib/mcp/define";
import type { ToolContext } from "@/lib/mcp/context";
import {
  departmentById,
  leadCount,
  nameOf,
  personById,
  seatOf,
  unknownDepartment,
  unknownPerson,
  wrongName,
} from "@/lib/mcp/tools/departments/lookup";
import { alone } from "@/lib/mcp/turns";
import { prisma } from "@/lib/prisma";
import { ROLE_LABEL } from "@/lib/team";

/** The org itself: which departments there are and who sits in them. Admins only. */

const admins = ({ facts }: ToolContext) => facts.isAdmin;

const departmentId = id("Which department, from get_departments_overview.");
const personId = id("Who, from get_departments_overview or list_people.");
const nameField = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .describe("The name, up to 60 characters. No other department may have it.");

/** As `cleanName` in the actions keeps it. */
const tidy = (name: string) => name.trim().replace(/\s+/g, " ");

const isMarketing = (name: string) =>
  name.toLowerCase() === MARKETING_DEPARTMENT.toLowerCase();

/** The one whose name this is already, however it is capitalised. */
const namesake = (name: string) =>
  prisma.department.findFirst({
    where: { name: { equals: name, mode: "insensitive" } },
    select: { id: true, name: true },
  });

/** Held from looking whether a name is free until it is taken. */
const NAMES = "department names";

const nameTaken = (name: string) => `"${name}" already exists.`;

const getOverview = defineTool({
  name: "get_departments_overview",
  title: "See every department",
  description:
    "Admins only. Every department with the people in it, leads first, whether it is a mini department, and the people who sit in none. A mini department's head owes no Monday meeting and no weekly submission. search looks in the names of departments and of the people in them.",
  group: "departments",
  kind: "read",
  input: z
    .object({
      search: z
        .string()
        .trim()
        .max(100)
        .optional()
        .describe("Part of a department's or a person's name."),
      ...paging(100, 50),
    })
    .strict(),
  available: admins,
  run: async (_ctx, { search, ...page }) => {
    const { departments, users } = await departmentsOverview();
    const terms = (search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    // As the page's own search: every word in the department's name or in one
    // of its people's.
    const found = (names: string[]) =>
      terms.every((t) => names.some((name) => name.toLowerCase().includes(t)));
    const person = (u: {
      id: string;
      name: string | null;
      email: string | null;
    }) => ({ person_id: u.id, name: nameOf(u), email: u.email });
    const { items, ...rest } = pageOf(
      departments.filter((d) =>
        found([d.name, ...d.memberships.map((m) => nameOf(m.user))]),
      ),
      page,
    );
    return data({
      departments: items.map((d) => ({
        id: d.id,
        name: d.name,
        mini_department: d.mini,
        people: d.memberships.map((m) => ({
          ...person(m.user),
          role: m.role === "LEAD" ? "lead" : "member",
        })),
      })),
      ...rest,
      without_department: users
        .filter((u) => u.memberships.length === 0 && found([nameOf(u)]))
        .map(person),
      seats: departments.reduce((sum, d) => sum + d.memberships.length, 0),
    });
  },
});

const create = defineTool({
  name: "create_department",
  title: "Create a department",
  description:
    "Admins only. Makes a new, empty full department, which people can pick from then on. Nobody is told. Put people in with add_department_membership; set_department_mini makes it a mini one.",
  group: "departments",
  kind: "write",
  input: z.object({ name: nameField }).strict(),
  available: admins,
  run: ({ user }, { name }) =>
    alone(user.id, NAMES, async () => {
      const clash = await namesake(tidy(name));
      if (clash) return refused(nameTaken(clash.name), "name");
      return fromThrowing(() => createDepartment(name), {
        refusals: ["Not authorized", nameTaken(tidy(name))],
        worked: async () => {
          const made = await namesake(tidy(name));
          return done(`Created the department ${tidy(name)}.`, {
            department_id: made?.id ?? null,
          });
        },
      });
    }),
});

const rename = defineTool({
  name: "rename_department",
  title: "Rename a department",
  description: `Admins only. Changes a department's name; everybody keeps their seat and nobody is told. Not to or from ${MARKETING_DEPARTMENT}: that name is what opens the content plan to its people, so it can only be changed on the website.`,
  group: "departments",
  kind: "write",
  idempotent: true,
  input: z
    .object({ department_id: departmentId, new_name: nameField })
    .strict(),
  available: admins,
  run: async ({ user }, { department_id, new_name }) => {
    const department = await departmentById(department_id);
    if (!department) return unknownDepartment();
    const name = tidy(new_name);
    if (department.name === name)
      return done(`It is called ${name} already. Nothing was changed.`);
    if (isMarketing(department.name) || isMarketing(name))
      return refused(
        `The name ${MARKETING_DEPARTMENT} is what lets a department's people into the content plan, so it isn't given or taken away here. If that is really meant, do it on ${siteUrl("/departments")}`,
      );
    return alone(user.id, NAMES, async () => {
      const clash = await namesake(name);
      if (clash && clash.id !== department_id)
        return refused(nameTaken(clash.name), "new_name");
      return fromThrowing(() => renameDepartment(department_id, name), {
        refusals: ["Not authorized", "Department not found", nameTaken(name)],
        worked: `Renamed ${department.name} to ${name}.`,
      });
    });
  },
});

const setMini = defineTool({
  name: "set_department_mini",
  title: "Make a department mini or full",
  description:
    "Admins only. A mini department's leads owe no Monday meeting and no weekly submission, and can't review sign-ups, approve or pay pay requests, or delete accounts. In a full one all of that applies, and a lead can be fined at once if this week's goals aren't in. The leads are notified.",
  group: "departments",
  kind: "destructive",
  idempotent: true,
  input: z
    .object({
      department_id: departmentId,
      mini: z.boolean().describe("true makes it mini, false makes it full."),
    })
    .strict(),
  available: admins,
  run: async (_ctx, { department_id, mini }) => {
    const department = await departmentById(department_id);
    if (!department) return unknownDepartment();
    const kind = mini ? "a mini department" : "a full department";
    if (department.mini === mini)
      return done(
        `${department.name} is ${kind} already. Nothing was changed.`,
      );
    const told = await leadCount(department_id);
    return fromThrowing(() => setDepartmentMini(department_id, mini), {
      refusals: ["Not authorized", "Department not found"],
      worked: `${department.name} is now ${kind}. ${
        told === 0
          ? "It has no lead, so nobody was told."
          : told === 1
            ? "Its lead was notified."
            : `Its ${told} leads were notified.`
      }`,
    });
  },
});

const remove = defineTool({
  name: "delete_department",
  title: "Delete a department",
  description: `Admins only. Deletes a department and every seat in it, for good. People keep their accounts and other departments; anyone left with none has to pick one before going on. Nobody is told. Deleting ${MARKETING_DEPARTMENT} shuts its people out of the content plan.`,
  group: "departments",
  kind: "destructive",
  input: z
    .object({
      department_id: departmentId,
      name: z
        .string()
        .trim()
        .min(1)
        .max(60)
        .describe("Its name as listed there, to be sure it is the right one."),
    })
    .strict(),
  available: admins,
  run: async (_ctx, { department_id, name }) => {
    const department = await departmentById(department_id);
    if (!department) return unknownDepartment();
    const wrong = wrongName(name, department.name);
    if (wrong) return wrong;
    const seats = await prisma.departmentMembership.findMany({
      where: { departmentId: department_id },
      select: {
        user: {
          select: {
            name: true,
            email: true,
            _count: { select: { memberships: true } },
          },
        },
      },
    });
    const stranded = seats
      .filter(({ user }) => user._count.memberships === 1)
      .map(({ user }) => nameOf(user));
    return fromThrowing(() => deleteDepartment(department_id), {
      refusals: ["Not authorized"],
      worked: `Deleted ${department.name} and its ${seats.length} ${seats.length === 1 ? "seat" : "seats"}.${
        stranded.length > 0
          ? ` Now in no department: ${stranded.slice(0, 50).join(", ")}${stranded.length > 50 ? ` and ${stranded.length - 50} more` : ""}.`
          : ""
      }`,
    });
  },
});

const addSeat = defineTool({
  name: "add_department_membership",
  title: "Put someone in a department",
  description:
    "Admins only. Gives a person a member's seat in any department; they are notified and keep their other seats. It opens what that department's people see, and puts them under its leads, who may assign to, fine and reward them. For a lead's seat, call set_department_role afterwards.",
  group: "departments",
  kind: "destructive",
  idempotent: true,
  input: z
    .object({ person_id: personId, department_id: departmentId })
    .strict(),
  available: admins,
  run: async (_ctx, { person_id, department_id }) => {
    const [person, department, seat] = await Promise.all([
      personById(person_id),
      departmentById(department_id),
      seatOf(person_id, department_id),
    ]);
    if (!person) return unknownPerson();
    if (!department) return unknownDepartment();
    const who = nameOf(person);
    if (seat)
      return done(
        `${who} is in ${department.name} already, as ${ROLE_LABEL[seat.role].toLowerCase()}. Nothing was changed.`,
      );
    return fromThrowing(() => addMembership(person_id, department_id), {
      refusals: ["Not authorized", "User not found", "Department not found"],
      worked: `Added ${who} to ${department.name} as a member. They were notified.`,
    });
  },
});

const setRole = defineTool({
  name: "set_department_role",
  title: "Make someone lead or member",
  description:
    "Admins only. Makes somebody already in a department its lead, or a member again; they are notified. A lead may assign to, fine and reward its members. In a full one they also let sign-ups in, approve and pay pay requests, may delete members' accounts, and owe the Monday meeting and weekly goals, fined at once if this week's aren't in.",
  group: "departments",
  kind: "destructive",
  idempotent: true,
  input: z
    .object({
      person_id: personId,
      department_id: departmentId,
      role: z.enum(["lead", "member"]).describe("The role they are to have."),
    })
    .strict(),
  available: admins,
  run: async (_ctx, { person_id, department_id, role }) => {
    const [person, department, seat] = await Promise.all([
      personById(person_id),
      departmentById(department_id),
      seatOf(person_id, department_id),
    ]);
    if (!person) return unknownPerson();
    if (!department) return unknownDepartment();
    const who = nameOf(person);
    const wanted = role === "lead" ? "LEAD" : "MEMBER";
    if (seat?.role === wanted)
      return done(
        `${who} is a ${role} of ${department.name} already. Nothing was changed.`,
      );
    return fromThrowing(
      () => setMembershipRole(person_id, department_id, wanted),
      {
        refusals: ["Not authorized", "They're not in that department"],
        worked: async () =>
          done(
            `${who} is now a ${role} of ${department.name}. They were notified.${await noLeadLeft(department)}`,
          ),
      },
    );
  },
});

const removeSeat = defineTool({
  name: "remove_department_membership",
  title: "Take someone out of a department",
  description:
    "Admins only. Takes away somebody's seat in any department, a lead's too, with what it let them do. They are notified, and keep their account and other departments; with none left, they have to pick one before they can go on.",
  group: "departments",
  kind: "destructive",
  idempotent: true,
  input: z
    .object({ person_id: personId, department_id: departmentId })
    .strict(),
  available: admins,
  run: async (_ctx, { person_id, department_id }) => {
    const [person, department, seat] = await Promise.all([
      personById(person_id),
      departmentById(department_id),
      seatOf(person_id, department_id),
    ]);
    if (!person) return unknownPerson();
    if (!department) return unknownDepartment();
    const who = nameOf(person);
    if (!seat)
      return done(`${who} isn't in ${department.name}. Nothing was changed.`);
    const last = person.memberships.length === 1;
    return fromThrowing(() => removeMembership(person_id, department_id), {
      refusals: ["Not authorized"],
      worked: async () =>
        done(
          `Took ${who} out of ${department.name}. They were notified.${
            last
              ? " It was their only department, so they have to pick one before they can go on."
              : ""
          }${seat.role === "LEAD" ? await noLeadLeft(department) : ""}`,
        ),
    });
  },
});

async function noLeadLeft(department: { id: string; name: string }) {
  return (await leadCount(department.id)) === 0
    ? ` ${department.name} has no lead now.`
    : "";
}

export const structure: AnyTool[] = [
  getOverview,
  create,
  rename,
  setMini,
  remove,
  addSeat,
  setRole,
  removeSeat,
];
