import * as z from "zod";

import { completeProfile } from "@/app/onboarding/actions";
import { chooseSignupDepartment } from "@/app/pending/actions";
import {
  joinDepartment,
  leaveDepartment,
  setAvatar,
  updateProfile,
} from "@/app/profile/actions";
import { AVATAR_EMOJIS, resolveAvatar, suggestedAnimal } from "@/lib/avatar";
import { toYmd } from "@/lib/dates";
import type { ToolContext } from "@/lib/mcp/context";
import {
  actionRedirect,
  data,
  day,
  defineTool,
  done,
  formOf,
  fromActionState,
  fromThrowing,
  id,
  refused,
  siteUrl,
  type AnyTool,
} from "@/lib/mcp/define";
import { whatChanged, withLines } from "@/lib/mcp/tools/changes";
import { prisma } from "@/lib/prisma";
import {
  normalizeInstagram,
  normalizeLinkedin,
  normalizeTelegram,
} from "@/lib/profile";

/** The signed-in person's own profile: contact details, animal and the departments they sit in. Never how they are paid. */

const everyone = () => true;

/** What the profile form is filled in with. */
const filledIn = (userId: string) =>
  prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      name: true,
      email: true,
      workPhone: true,
      telegramUsername: true,
      birthday: true,
      linkedin: true,
      instagram: true,
      avatar: true,
    },
  });

const animalsTaken = async (exceptUserId: string) =>
  (
    await prisma.user.findMany({
      where: { avatar: { not: null }, NOT: { id: exceptUserId } },
      select: { avatar: true },
    })
  ).map((one) => one.avatar as string);

const departmentsByName = () =>
  prisma.department.findMany({
    orderBy: { name: "asc" },
    select: { id: true, name: true },
  });

/** A date somebody can have been born on. What it catches is a mistyped year. */
const birthday = (what: string) =>
  day(what)
    .refine(
      (ymd) => new Date(`${ymd}T00:00:00Z`).getTime() <= Date.now(),
      "That's in the future: check the year.",
    )
    .refine(
      (ymd) => ymd >= "1900-01-01",
      "That's too long ago: check the year.",
    );

const line = (what: string) => z.string().trim().min(1).max(200).describe(what);

const getMyProfile = defineTool({
  name: "get_my_profile",
  title: "Get my profile",
  description:
    "The signed-in person's own profile as their profile page shows it: name, email, work phone, Telegram, birthday, LinkedIn, Instagram, their animal, and the departments they sit in. It says nothing about how they are paid: payment details are only on the website.",
  group: "profile",
  kind: "read",
  input: z.object({}).strict(),
  available: everyone,
  run: async ({ user, facts }) => {
    const [me, seats] = await Promise.all([
      filledIn(user.id),
      facts.memberships(),
    ]);
    return data({
      name: me.name,
      email: me.email,
      work_phone: me.workPhone,
      telegram: me.telegramUsername,
      birthday: me.birthday ? toYmd(me.birthday) : null,
      linkedin: me.linkedin,
      instagram: me.instagram,
      animal: resolveAvatar(me.avatar, me.email ?? me.name).emoji,
      departments: seats.map((seat) => ({
        id: seat.departmentId,
        name: seat.name,
        role: seat.role === "LEAD" ? "lead" : "member",
      })),
      url: siteUrl("/profile"),
    });
  },
});

const updateProfileTool = defineTool({
  name: "update_profile",
  title: "Edit my profile",
  description:
    "Changes the signed-in person's own name, work phone, Telegram, birthday, LinkedIn or Instagram. What is left out stays as it is. Everybody approved sees all of these on the Team page but the year of birth. The email is their sign-in and can't be changed; departments have their own tools. Nobody is told.",
  group: "profile",
  keywords: "change phone number name birthday telegram",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      name: line("First and last name.").optional(),
      work_phone: line("With the country code.").optional(),
      telegram: line(
        "The Telegram username, with or without the @.",
      ).optional(),
      birthday: birthday("The date of birth.").optional(),
      linkedin: line("The LinkedIn profile, an address or a name.")
        .nullable()
        .optional()
        .describe(
          "The LinkedIn profile, an address or a name. null clears it.",
        ),
      instagram: line("The Instagram username.")
        .nullable()
        .optional()
        .describe("The Instagram username. null clears it."),
    })
    .strict(),
  available: everyone,
  run: async ({ user }, input) => {
    const me = await filledIn(user.id);
    // The action saves the whole form, and what the form leaves out it empties.
    // So the form is the profile, with what was given on top.
    const next = {
      name: input.name ?? me.name,
      workPhone: input.work_phone ?? me.workPhone,
      telegramUsername: input.telegram
        ? normalizeTelegram(input.telegram)
        : me.telegramUsername,
      birthday: input.birthday ?? (me.birthday && toYmd(me.birthday)),
      linkedin:
        input.linkedin === undefined
          ? me.linkedin
          : input.linkedin && normalizeLinkedin(input.linkedin),
      instagram:
        input.instagram === undefined
          ? me.instagram
          : input.instagram && normalizeInstagram(input.instagram),
    };
    const lines = whatChanged([
      ["Name", me.name, next.name],
      ["Work phone", me.workPhone, next.workPhone],
      ["Telegram", me.telegramUsername, next.telegramUsername],
      ["Birthday", me.birthday && toYmd(me.birthday), next.birthday],
      ["LinkedIn", me.linkedin, next.linkedin],
      ["Instagram", me.instagram, next.instagram],
    ]);
    if (lines.length === 0)
      return done("Nothing to change: the profile is like that already.");
    return withLines(
      await fromActionState(
        await updateProfile({ error: null, saved: false }, formOf(next)),
        "Saved your profile.",
      ),
      lines,
    );
  },
});

const listAnimals = defineTool({
  name: "list_animals",
  title: "List free animals",
  description:
    "The animals nobody wears yet, which set_animal takes, and the one the signed-in person has now. An animal is somebody's picture across the site, and no two people share one.",
  group: "profile",
  kind: "read",
  input: z.object({}).strict(),
  available: everyone,
  run: async ({ user }) => {
    const [me, taken] = await Promise.all([
      filledIn(user.id),
      animalsTaken(user.id),
    ]);
    const others = new Set(taken);
    return data({
      mine: me.avatar,
      free: AVATAR_EMOJIS.filter(
        (emoji) => emoji !== me.avatar && !others.has(emoji),
      ),
    });
  },
});

const setAnimal = defineTool({
  name: "set_animal",
  title: "Choose my animal",
  description:
    "Changes the animal the signed-in person wears across the site. It must be one from list_animals: the one they give up is free for others to take from then on. Nobody is told.",
  group: "profile",
  keywords: "avatar picture",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      emoji: z
        .string()
        .trim()
        .min(1)
        .max(20)
        .describe("The animal itself, an emoji from list_animals."),
    })
    .strict(),
  available: everyone,
  run: async (_ctx, { emoji }) => {
    const result = await setAvatar(emoji);
    if (result.ok) return done(`Your animal is ${emoji}.`);
    return refused(
      result.error === "taken"
        ? "That one was just taken. Pick another from list_animals."
        : "That isn't one of the animals. Pick one from list_animals.",
      "emoji",
    );
  },
});

const listDepartments = defineTool({
  name: "list_departments",
  title: "List departments",
  description:
    "Every department in the company, by name, with the id other tools take, and which of them the signed-in person sits in.",
  group: "profile",
  kind: "read",
  input: z.object({}).strict(),
  available: everyone,
  run: async ({ facts }) => {
    const [departments, seats] = await Promise.all([
      departmentsByName(),
      facts.memberships(),
    ]);
    const mine = new Map(seats.map((seat) => [seat.departmentId, seat.role]));
    return data({
      departments: departments.map(({ id, name }) => ({
        id,
        name,
        my_role: mine.has(id)
          ? mine.get(id) === "LEAD"
            ? "lead"
            : "member"
          : null,
      })),
    });
  },
});

const departmentId = id("The department, from list_departments.");

/** Not every department has a lead to hear of who comes and goes. */
const leadsTold = async (departmentId: string, me: string) =>
  (await prisma.departmentMembership.count({
    where: { departmentId, role: "LEAD", userId: { not: me } },
  })) > 0
    ? "Its leads were told."
    : "It has no lead, so nobody was told.";

const joinDepartmentTool = defineTool({
  name: "join_department",
  title: "Join a department",
  description:
    "Puts the signed-in person in a department as a member, at once and without anybody's approval. It opens what that department sees, its guides for one, and its leads are notified. In a mini department that has no lead yet, whoever joins first becomes the lead. leave_department undoes a member's seat, not a lead's.",
  group: "profile",
  // It hands out access, and sometimes a seat only an admin can take back.
  keywords: "team",
  kind: "destructive",
  idempotent: true,
  input: z.object({ department_id: departmentId }).strict(),
  available: everyone,
  run: async ({ user }, { department_id }) => {
    const seat = () =>
      prisma.departmentMembership.findUnique({
        where: {
          userId_departmentId: { userId: user.id, departmentId: department_id },
        },
        select: { role: true, department: { select: { name: true } } },
      });
    const before = await seat();
    if (before) return done(`You are already in ${before.department.name}.`);
    return fromThrowing(() => joinDepartment(department_id), {
      refusals: [
        "Your account is still waiting for approval.",
        "Department not found",
      ],
      worked: async () => {
        const now = await seat();
        const name = now?.department.name ?? "the department";
        return done(
          now?.role === "LEAD"
            ? `You joined ${name} and lead it: it is a mini department and had no lead. That carries no meeting or weekly duties. Only an admin can hand the seat to somebody else.`
            : `You joined ${name} as a member. ${await leadsTold(department_id, user.id)}`,
        );
      },
    });
  },
});

const leaveDepartmentTool = defineTool({
  name: "leave_department",
  title: "Leave a department",
  description:
    "Takes the signed-in person out of a department they are a member of, and notifies its leads. They lose what only that department sees. Refused for a department they lead, which only an admin can change, and for the last one they have.",
  group: "profile",
  keywords: "quit team",
  kind: "destructive",
  idempotent: true,
  input: z.object({ department_id: departmentId }).strict(),
  available: everyone,
  run: async ({ user, facts }, { department_id }) => {
    const seat = (await facts.memberships()).find(
      (one) => one.departmentId === department_id,
    );
    if (!seat)
      return refused("You aren't in that department.", "department_id");
    return fromThrowing(() => leaveDepartment(department_id), {
      refusals: [
        "You lead this department — ask an admin to hand the lead role over first.",
        "You need at least one department — join another first.",
      ],
      worked: async () =>
        done(
          `You left ${seat.name}. ${await leadsTold(department_id, user.id)}`,
        ),
    });
  },
});

/** Approved, and the setup page still ahead of them. The page turns everybody else away; its action would not. */
const settingUp = async ({ facts }: ToolContext) =>
  (await facts.approved()) && !(await facts.onboarded());

const completeOnboarding = defineTool({
  name: "complete_onboarding",
  title: "Finish setting up",
  description:
    "Finishes the setup page for somebody approved whose profile is still missing something, which opens the rest of the site to them. What is already on file can be left out. They join the departments given as a member; in a mini department without a lead, the first to join leads it. Without an animal, one that nobody wears is picked.",
  group: "profile",
  kind: "destructive",
  idempotent: true,
  input: z
    .object({
      name: line("First and last name.").optional(),
      work_phone: line("With the country code.").optional(),
      telegram: line(
        "The Telegram username, with or without the @.",
      ).optional(),
      birthday: birthday("The date of birth.").optional(),
      department_ids: z
        .array(id("A department, from list_departments."))
        .max(50)
        .default([])
        .describe(
          "The departments to join, from list_departments. At least one, unless they already sit in one.",
        ),
      emoji: z
        .string()
        .trim()
        .min(1)
        .max(20)
        .optional()
        .describe("The animal to wear, from list_animals. Leave out for any."),
    })
    .strict(),
  available: settingUp,
  run: async ({ user, facts }, input) => {
    const [me, taken, seats] = await Promise.all([
      filledIn(user.id),
      animalsTaken(user.id),
      facts.memberships(),
    ]);
    const form = formOf({
      name: input.name ?? me.name,
      workPhone: input.work_phone ?? me.workPhone,
      telegramUsername: input.telegram ?? me.telegramUsername,
      birthday: input.birthday ?? (me.birthday && toYmd(me.birthday)),
      avatar:
        input.emoji ?? suggestedAnimal(me.avatar, taken, user.email ?? user.id),
      departmentIds:
        input.department_ids.length > 0
          ? input.department_ids
          : seats.map((seat) => seat.departmentId),
    });
    return actionRedirect(() => completeProfile({ error: null }, form), {
      to: "/dashboard",
      worked: async () => {
        const had = new Set(seats.map((seat) => seat.departmentId));
        const now = await prisma.departmentMembership.findMany({
          where: { userId: user.id },
          orderBy: { department: { name: "asc" } },
          select: {
            departmentId: true,
            role: true,
            department: { select: { name: true } },
          },
        });
        const joined = now.filter((seat) => !had.has(seat.departmentId));
        const names = (which: typeof now) =>
          which.map((seat) => seat.department.name).join(" and ");
        const led = joined.filter((seat) => seat.role === "LEAD");
        return done(
          [
            "The profile is finished, and the rest of FreshWeek is open.",
            ...(joined.length > 0 ? [`You joined ${names(joined)}.`] : []),
            ...(led.length > 0
              ? [
                  `You lead ${names(led)}: it had no lead, and only an admin can hand that seat to somebody else.`,
                ]
              : []),
          ].join(" "),
        );
      },
    });
  },
});

const requestDepartment = defineTool({
  name: "request_department",
  title: "Say which department I'm joining",
  description:
    "For somebody whose account is still waiting for approval: says which department they are joining, which notifies its leads and the admin who can let them in. It can be changed while they wait; nobody is told twice. It is a request and not a seat: departments are joined after approval.",
  group: "profile",
  kind: "write",
  idempotent: true,
  input: z.object({ department_id: departmentId }).strict(),
  available: async ({ facts }) => !(await facts.approved()),
  run: async (_ctx, { department_id }) =>
    fromActionState(await chooseSignupDepartment(department_id), async () => {
      const department = await prisma.department.findUnique({
        where: { id: department_id },
        select: { name: true },
      });
      return done(
        `You asked to join ${department?.name ?? "the department"}. Those who can approve you were told.`,
      );
    }),
});

export const profile: AnyTool[] = [
  getMyProfile,
  updateProfileTool,
  listAnimals,
  setAnimal,
  listDepartments,
  joinDepartmentTool,
  leaveDepartmentTool,
  completeOnboarding,
  requestDepartment,
];
