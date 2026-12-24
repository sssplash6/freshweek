import * as z from "zod";

import {
  assignTask,
  deleteAssignedTask,
  editAssignedTask,
} from "@/app/admin/actions";
import { setAssignedTaskDone } from "@/app/dashboard/actions";
import { tasksAssignedBy, tasksAssignedTo } from "@/lib/assignedTasks";
import { fromYmd, toYmd } from "@/lib/dates";
import {
  data,
  day,
  defineTool,
  done,
  fromThrowing,
  id,
  NOT_FOUND,
  pageOf,
  paging,
  refused,
  type AnyTool,
} from "@/lib/mcp/define";
import { whatChanged, withLines } from "@/lib/mcp/tools/changes";
import { nameOf, namesOf, pick } from "@/lib/mcp/tools/people/who";
import { prisma } from "@/lib/prisma";
import type { AssignScope } from "@/generated/prisma/enums";

/**
 * Tasks assigned to somebody by an admin or their lead: a list of its own on the
 * dashboard, apart from the goals people set and delegate themselves.
 */

const PERIOD = { WEEKLY: "weekly", MONTHLY: "monthly" } as const;
const SCOPE: Record<(typeof PERIOD)[AssignScope], AssignScope> = {
  weekly: "WEEKLY",
  monthly: "MONTHLY",
};
const period = z.enum(["weekly", "monthly"]);
const title = z.string().trim().min(1).max(300);
const note = z.string().trim().max(500);

const rowOf = (task: {
  id: string;
  title: string;
  note: string | null;
  scope: AssignScope;
  deadline: Date | null;
  completedAt: Date | null;
}) => ({
  id: task.id,
  title: task.title,
  note: task.note,
  period: PERIOD[task.scope],
  deadline: task.deadline && toYmd(task.deadline),
  done: task.completedAt !== null,
});

const listAssignedTasks = defineTool({
  name: "list_assigned_tasks",
  title: "List assigned tasks",
  description:
    "Tasks assigned to the signed-in person by an admin or their lead (to_me), or the ones they assigned to others, with who has each (by_me). Unfinished first, then newest. Goals people set themselves or delegated to each other are not here.",
  group: "assigned",
  kind: "read",
  input: z
    .object({
      direction: z
        .enum(["to_me", "by_me"])
        .default("to_me")
        .describe("Whose list: tasks given to me, or tasks I gave."),
      done: z
        .boolean()
        .optional()
        .describe("true: only finished. false: only unfinished."),
      period: period
        .optional()
        .describe("Only weekly or only monthly tasks. Leave out for both."),
      ...paging(40, 30),
    })
    .strict(),
  available: ({ facts }) => facts.onboarded(),
  run: async ({ user }, given) => {
    const rows =
      given.direction === "to_me"
        ? (await tasksAssignedTo(user.id)).map(rowOf)
        : (await tasksAssignedBy(user.id)).map((task) => ({
            ...rowOf(task),
            assigned_to: { id: task.user.id, name: nameOf(task.user) },
          }));
    const wanted = rows
      .filter(
        (row) =>
          (given.done === undefined || row.done === given.done) &&
          (given.period === undefined || row.period === given.period),
      )
      .sort((a, b) => Number(a.done) - Number(b.done));
    const { items, ...page } = pageOf(wanted, given);
    return data({
      tasks: items,
      ...page,
      unfinished: rows.filter((row) => !row.done).length,
    });
  },
});

/** How many new tasks an answer gives the ids of. */
const MOST_NAMED = 60;

const assignTasks = defineTool({
  name: "assign_tasks",
  title: "Assign tasks",
  description:
    "Assigns one or more tasks to one or more people: everybody named gets every title, with the same deadline, note and period. Admins may assign to anyone, a department lead to the members under them. Each person gets one notification. A lead can't delete a task afterwards, only edit it.",
  group: "assigned",
  keywords: "give someone a task goal",
  // A lead can't take it back, and one call reaches as many people as it names.
  kind: "destructive",
  input: z
    .object({
      person_ids: z
        .array(id("A person."))
        .min(1)
        .max(200)
        .describe("Who gets them, from list_people with purpose assign."),
      titles: z
        .array(title.describe("One task."))
        .min(1)
        .max(30)
        .describe("What to do, one entry for each task."),
      deadline: day("Due day of all of them. Leave out for none.").optional(),
      note: note.optional().describe("A note shown with each."),
      period: period
        .default("weekly")
        .describe("Which view of their dashboard shows it."),
    })
    .strict(),
  available: async ({ facts }) => {
    const scope = await facts.manages();
    return scope === "all" || scope.size > 0;
  },
  run: async (ctx, { person_ids, titles, deadline, note, period }) => {
    const people = await pick(ctx, "assign", person_ids);
    if (!people) return refused(NOT_FOUND, "person_ids");
    const ids = people.map((one) => one.id);
    return fromThrowing(
      () => assignTask(ids, titles, deadline ?? null, note, SCOPE[period]),
      {
        refusals: ["Not authorized", "User not found"],
        worked: async () => {
          const what =
            titles.length === 1
              ? `the ${period} task “${titles[0]}”`
              : `${titles.length} ${period} tasks`;
          const count = ids.length * titles.length;
          // The action doesn't say what it made: these are the newest ones.
          const made = await prisma.assignedTask.findMany({
            where: {
              assignedById: ctx.user.id,
              userId: { in: ids },
              title: { in: titles },
              scope: SCOPE[period],
              note: note || null,
              deadline: deadline ? fromYmd(deadline) : null,
            },
            orderBy: { createdAt: "desc" },
            take: count,
            select: { id: true, userId: true, title: true },
          });
          return done(
            `Assigned ${what} to ${namesOf(people)}${deadline ? `, due ${deadline}` : ""}${ids.length > 1 ? `: ${count} tasks in all` : ""}. ${people.length === 1 ? "They were" : "Each of them was"} notified.${count > MOST_NAMED ? " list_assigned_tasks with direction by_me has their ids." : ""}`,
            count <= MOST_NAMED
              ? {
                  tasks: made.map((task) => ({
                    id: task.id,
                    person_id: task.userId,
                    title: task.title,
                  })),
                }
              : undefined,
          );
        },
      },
    );
  },
});

const editTask = defineTool({
  name: "edit_assigned_task",
  title: "Edit an assigned task",
  description:
    "Changes the title, note, deadline or period of one task the signed-in person assigned; an admin may edit any. A field left out stays as it is. The person who has the task is notified. Who has it can't be changed.",
  group: "assigned",
  kind: "write",
  input: z
    .object({
      task_id: id("The task, from list_assigned_tasks."),
      title: title.optional().describe("New title."),
      deadline: day("New due day.")
        .nullable()
        .optional()
        .describe("New due day, YYYY-MM-DD. null removes it."),
      note: note.nullable().optional().describe("New note. null removes it."),
      period: period.optional().describe("Moves it to that view."),
    })
    .strict(),
  // Whoever has assigned something may still edit it, a lead no longer included.
  available: () => true,
  run: async ({ user, facts }, { task_id, ...given }) => {
    const task = await prisma.assignedTask.findFirst({
      where: {
        id: task_id,
        ...(facts.isAdmin ? {} : { assignedById: user.id }),
      },
      select: {
        title: true,
        note: true,
        scope: true,
        deadline: true,
        user: { select: { name: true, email: true } },
      },
    });
    if (!task) return refused(NOT_FOUND, "task_id");
    const now = {
      title: task.title,
      deadline: task.deadline && toYmd(task.deadline),
      note: task.note,
      period: PERIOD[task.scope],
    };
    const next = {
      title: given.title ?? now.title,
      deadline: given.deadline === undefined ? now.deadline : given.deadline,
      note: given.note === undefined ? now.note : given.note || null,
      period: given.period ?? now.period,
    };
    // The action tells the person whatever it is sent, a change or not.
    if (JSON.stringify(next) === JSON.stringify(now))
      return refused("That's how the task already is, so nothing was sent.");
    return fromThrowing(
      () =>
        editAssignedTask(
          task_id,
          next.title,
          next.deadline,
          next.note ?? "",
          SCOPE[next.period],
        ),
      {
        refusals: ["Task not found", "Not authorized"],
        worked: () =>
          withLines(
            done(
              `Saved “${next.title}”, assigned to ${nameOf(task.user)}. They were notified.`,
              { task_id, ...next },
            ),
            whatChanged([
              ["Title", now.title, next.title],
              ["Deadline", now.deadline, next.deadline],
              ["Note", now.note, next.note],
              ["Period", now.period, next.period],
            ]),
          ),
      },
    );
  },
});

const deleteTask = defineTool({
  name: "delete_assigned_task",
  title: "Delete an assigned task",
  description:
    "Deletes one assigned task from the person who has it, for good. Admins only: a lead can't delete a task they assigned. Nobody is told.",
  group: "assigned",
  kind: "destructive",
  input: z
    .object({ task_id: id("The task, from admin_list_assigned_tasks.") })
    .strict(),
  available: ({ facts }) => facts.isAdmin,
  run: async (_ctx, { task_id }) => {
    const task = await prisma.assignedTask.findUnique({
      where: { id: task_id },
      select: { title: true, user: { select: { name: true, email: true } } },
    });
    if (!task) return refused(NOT_FOUND, "task_id");
    return fromThrowing(() => deleteAssignedTask(task_id), {
      refusals: ["Not authorized"],
      worked: `Deleted “${task.title}”, which was assigned to ${nameOf(task.user)}. They were not told.`,
    });
  },
});

const setTaskDone = defineTool({
  name: "set_assigned_task_done",
  title: "Tick an assigned task",
  description:
    "Marks a task assigned to the signed-in person finished, or not finished again. Only their own. Nobody is notified, but whoever assigned it sees it.",
  group: "assigned",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      task_id: id("The task, from list_assigned_tasks."),
      done: z.boolean().describe("true: finished. false: not finished."),
    })
    .strict(),
  available: ({ facts }) => facts.onboarded(),
  run: async ({ user }, { task_id, done: finished }) => {
    const task = await prisma.assignedTask.findFirst({
      where: { id: task_id, userId: user.id },
      select: { title: true, completedAt: true },
    });
    if (!task) return refused(NOT_FOUND, "task_id");
    const worked = `“${task.title}” is marked ${finished ? "finished" : "not finished"}.`;
    // Ticking it again would move the day it was finished.
    if ((task.completedAt !== null) === finished) return done(worked);
    return fromThrowing(() => setAssignedTaskDone(task_id, finished), {
      refusals: ["Task not found"],
      worked,
    });
  },
});

export const assigned: AnyTool[] = [
  listAssignedTasks,
  assignTasks,
  editTask,
  deleteTask,
  setTaskDone,
];
