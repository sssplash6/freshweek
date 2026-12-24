import * as z from "zod";

import {
  addMeetingTodo,
  delegateMeetingTodo,
  deleteMeetingTodo,
  updateMeetingTodo,
} from "@/app/meetings/actions";
import { toYmd } from "@/lib/dates";
import {
  day,
  defineTool,
  done,
  fromActionState,
  id,
  NOT_FOUND,
  refused,
  type AnyTool,
  type ToolResult,
} from "@/lib/mcp/define";
import { manageableUserIds } from "@/lib/manage";
import { whatChanged, withLines } from "@/lib/mcp/tools/changes";
import { openMeeting } from "@/lib/mcp/tools/meetings/open";
import { meetingPeople } from "@/lib/meetingNotesJobs";
import { prisma } from "@/lib/prisma";
import type { User } from "@/generated/prisma/client";

/** The to-dos of a meeting: everybody in it edits them, and whoever manages people hands them out. */

const todoId = id("The to-do, from get_meeting.");
const title = z.string().trim().min(1).max(300);

type Todo = {
  meetingNoteId: string;
  title: string;
  due: Date | null;
  suggestedUserId: string | null;
  suggestedUser: { name: string | null } | null;
};

/** The to-do, if its meeting is one this person may open and has its notes. */
async function openTodo(
  userId: string,
  todo_id: string,
): Promise<
  | { refusal: ToolResult; todo?: undefined }
  | { refusal?: undefined; todo: Todo }
> {
  const todo = await prisma.meetingNoteTodo.findUnique({
    where: { id: todo_id },
    select: {
      meetingNoteId: true,
      title: true,
      due: true,
      suggestedUserId: true,
      suggestedUser: { select: { name: true } },
    },
  });
  if (!todo) return { refusal: refused(NOT_FOUND, "todo_id") };
  const { refusal } = await openMeeting(userId, todo.meetingNoteId, {
    ready: true,
    field: "todo_id",
  });
  return refusal ? { refusal } : { todo };
}

/** The name of somebody this person may hand a to-do to, or null: the page's own list. */
async function assignableName(user: User, assigneeId: string) {
  const scope = await manageableUserIds(user);
  if (scope !== "all" && !scope.has(assigneeId)) return null;
  const person = (await meetingPeople()).find((p) => p.id === assigneeId);
  return person?.name ?? null;
}

const NOT_YOUR_PEOPLE = "You can only assign to people you manage.";

const addTodo = defineTool({
  name: "add_meeting_todo",
  title: "Add a to-do to a meeting",
  description:
    "Adds a to-do at the end of a meeting's list. Anyone in the meeting may, once its notes are ready. Nobody is told; delegate_meeting_todo hands it to somebody, update_meeting_todo gives it a due date.",
  group: "meetings",
  kind: "write",
  input: z
    .object({
      meeting_id: id("The meeting, from list_meetings."),
      title: title.describe("What has to be done, up to 300 characters."),
    })
    .strict(),
  available: () => true,
  run: async ({ user }, { meeting_id, title }) => {
    const { refusal } = await openMeeting(user.id, meeting_id, { ready: true });
    if (refusal) return refusal;
    return fromActionState(
      await addMeetingTodo(meeting_id, title),
      async () => {
        const todo = await prisma.meetingNoteTodo.findFirst({
          where: { meetingNoteId: meeting_id, title },
          orderBy: [{ position: "desc" }, { createdAt: "desc" }],
          select: { id: true },
        });
        return done("Added the to-do.", { meeting_id, todo_id: todo?.id });
      },
    );
  },
});

const updateTodo = defineTool({
  name: "update_meeting_todo",
  title: "Edit a meeting's to-do",
  description:
    "Changes a to-do's words, due date or intended owner. Anyone in the meeting may, until it is delegated. A field left out stays as it is. Naming an owner only notes who should do it, assigns nothing and tells nobody; only somebody you may assign to can be named.",
  group: "meetings",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      todo_id: todoId,
      title: title.optional().describe("The new words, up to 300 characters."),
      due: day("The day it is due.")
        .nullable()
        .optional()
        .describe("The day it is due, YYYY-MM-DD. null removes it."),
      owner_id: id(
        "Who should do it, one of you_may_assign_to in get_meeting.",
      ).optional(),
    })
    .strict(),
  available: () => true,
  run: async ({ user }, given) => {
    const { refusal, todo } = await openTodo(user.id, given.todo_id);
    if (refusal) return refusal;
    if (
      given.title === undefined &&
      given.due === undefined &&
      given.owner_id === undefined
    )
      return refused("Say what to change: title, due or owner_id.");
    const owner = given.owner_id ?? todo.suggestedUserId;
    // Somebody already named stays, whoever saves; a new name is one to assign to.
    const was = todo.suggestedUser?.name ?? null;
    const name =
      owner && owner !== todo.suggestedUserId
        ? await assignableName(user, owner)
        : was;
    if (owner && owner !== todo.suggestedUserId && !name)
      return refused(NOT_YOUR_PEOPLE, "owner_id");
    const title = given.title ?? todo.title;
    const dueWas = todo.due && toYmd(todo.due);
    const due = given.due === undefined ? dueWas : given.due;
    return withLines(
      await fromActionState(
        await updateMeetingTodo(given.todo_id, {
          title,
          due,
          suggestedUserId: owner,
        }),
        `Saved the to-do “${title}”. Nobody was told.`,
      ),
      whatChanged([
        ["Words", todo.title, title],
        ["Due", dueWas, due],
        ["Owner", was, name],
      ]),
    );
  },
});

const delegateTodo = defineTool({
  name: "delegate_meeting_todo",
  title: "Assign a meeting's to-do",
  description:
    "Hands a to-do to somebody you manage: it becomes a weekly task on their dashboard, and they are notified. Once only for each to-do. Left out, the title, due date and person are the to-do's own. Admins may assign to anyone, department leads to their members.",
  group: "meetings",
  // A task on somebody else's dashboard, which only an admin can take off again.
  kind: "destructive",
  input: z
    .object({
      todo_id: todoId,
      assignee_id: id(
        "Who gets it, one of you_may_assign_to in get_meeting. Leave out for the owner the to-do names.",
      ).optional(),
      title: title
        .optional()
        .describe(
          "The task's words, if not the to-do's, up to 300 characters.",
        ),
      due: day("The task's deadline.")
        .nullable()
        .optional()
        .describe("The task's deadline, YYYY-MM-DD. null for none."),
    })
    .strict(),
  // Whoever manages nobody has no such button.
  available: async ({ facts }) => {
    const scope = await facts.manages();
    return scope === "all" || scope.size > 0;
  },
  run: async ({ user }, given) => {
    const { refusal, todo } = await openTodo(user.id, given.todo_id);
    if (refusal) return refusal;
    const assigneeId = given.assignee_id ?? todo.suggestedUserId;
    if (!assigneeId)
      return refused(
        "Say who it goes to: the to-do names nobody.",
        "assignee_id",
      );
    const name = await assignableName(user, assigneeId);
    if (!name) return refused(NOT_YOUR_PEOPLE, "assignee_id");
    const title = given.title ?? todo.title;
    const due =
      given.due === undefined ? todo.due && toYmd(todo.due) : given.due;
    return fromActionState(
      await delegateMeetingTodo(given.todo_id, assigneeId, title, due),
      async () => {
        const linked = await prisma.meetingNoteTodo.findUnique({
          where: { id: given.todo_id },
          select: { assignedTaskId: true },
        });
        return done(
          `Assigned “${title}” to ${name}${due ? `, due ${due}` : ""}. They were notified.`,
          { todo_id: given.todo_id, task_id: linked?.assignedTaskId },
        );
      },
    );
  },
});

const deleteTodo = defineTool({
  name: "delete_meeting_todo",
  title: "Delete a meeting's to-do",
  description:
    "Takes a to-do off a meeting's list for everyone in it, for good. Anyone in the meeting may. If it was already assigned, the task stays with the person who has it. Nobody is told.",
  group: "meetings",
  kind: "destructive",
  input: z.object({ todo_id: todoId }).strict(),
  available: () => true,
  run: async ({ user }, { todo_id }) => {
    const { refusal, todo } = await openTodo(user.id, todo_id);
    if (refusal) return refusal;
    return fromActionState(
      await deleteMeetingTodo(todo_id),
      `Deleted the to-do “${todo.title}”.`,
    );
  },
});

export const todoTools: AnyTool[] = [
  addTodo,
  updateTodo,
  delegateTodo,
  deleteTodo,
];
