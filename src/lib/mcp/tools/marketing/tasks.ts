import * as z from "zod";

import {
  delegateTask,
  deleteTask,
  setTaskDone,
  setTaskProgress,
  updateTask,
} from "@/app/marketing/actions";
import { toYmd } from "@/lib/dates";
import { MAX_TASK_NOTE, MAX_TASK_TITLE } from "@/lib/marketing";
import {
  day,
  defineTool,
  done,
  fromActionState,
  id,
  NOT_FOUND,
  refused,
  type AnyTool,
} from "@/lib/mcp/define";
import { whatChanged, withLines } from "@/lib/mcp/tools/changes";
import {
  asStored,
  clearable,
  isEmpty,
  namesFor,
  NOTHING_NEW,
  notified,
  orStored,
  program,
  worksInPlan,
} from "@/lib/mcp/tools/marketing/fields";
import { prisma } from "@/lib/prisma";

/** The tasks the marketing team hands each other. They are apart from weekly goals. */

const taskId = id("The task, from get_content_plan.");
const title = z.string().trim().min(1).max(MAX_TASK_TITLE);
const note = z.string().trim().max(MAX_TASK_NOTE);

const createTask = defineTool({
  name: "create_marketing_task",
  title: "Hand over a marketing task",
  description:
    "Hands a task on the content plan to somebody in Marketing, oneself included. They are notified. It is apart from weekly goals and doesn't count toward them.",
  group: "marketing",
  kind: "write",
  input: z
    .object({
      title: title.describe("What needs doing, up to 200 characters."),
      assignee_id: id(
        "Who does it: somebody in Marketing, from team in get_content_plan.",
      ),
      due: day("The day it is due.").optional(),
      note: note
        .optional()
        .describe(
          "Links, details, what done looks like. Up to 1,000 characters.",
        ),
      program,
    })
    .strict(),
  available: worksInPlan,
  run: async ({ user }, given) =>
    fromActionState(
      await delegateTask({
        title: given.title,
        note: given.note,
        dueOn: given.due,
        assigneeId: given.assignee_id,
        program: given.program,
      }),
      async () => {
        const task = await prisma.marketingTask.findFirst({
          where: { createdById: user.id, title: asStored(given.title) },
          orderBy: { createdAt: "desc" },
          select: { id: true, assignee: { select: { name: true } } },
        });
        return done(
          given.assignee_id === user.id
            ? `Added “${given.title}” to your own tasks.`
            : `Handed “${given.title}” to ${task?.assignee.name ?? "them"}. They were notified.`,
          { task_id: task?.id },
        );
      },
    ),
});

const updateATask = defineTool({
  name: "update_marketing_task",
  title: "Edit a marketing task",
  description:
    "Changes a task on the content plan. A field left out stays as it is. Only for whoever set it, Marketing's lead and admins. Whoever has it is notified of every change, and somebody it is taken from too.",
  group: "marketing",
  kind: "write",
  // What is so already is not saved again, so asking twice tells nobody twice.
  idempotent: true,
  input: z
    .object({
      task_id: taskId,
      title: title.optional().describe("Up to 200 characters."),
      assignee_id: id(
        "Who does it now: somebody in Marketing, from team in get_content_plan.",
      ).optional(),
      due: clearable(day("The day it is due. null for none.")),
      note: note
        .nullable()
        .optional()
        .describe("Up to 1,000 characters. null removes it."),
      program,
    })
    .strict(),
  available: worksInPlan,
  run: async ({ user }, { task_id, ...given }) => {
    const now = await prisma.marketingTask.findUnique({
      where: { id: task_id },
      select: {
        title: true,
        note: true,
        dueOn: true,
        assigneeId: true,
        program: true,
      },
    });
    if (!now) return refused(NOT_FOUND, "task_id");
    if (isEmpty(given)) return refused("Say what to change.");
    const next = {
      title: given.title ? asStored(given.title) : now.title,
      note: orStored(given.note, now.note) || null,
      dueOn: orStored(given.due, now.dueOn && toYmd(now.dueOn)),
      assigneeId: given.assignee_id ?? now.assigneeId,
      program: orStored(given.program, now.program),
    };
    const name = await namesFor([now.assigneeId, next.assigneeId]);
    const lines = whatChanged([
      ["Title", now.title, next.title],
      ["Who has it", name(now.assigneeId), name(next.assigneeId)],
      ["Due", now.dueOn && toYmd(now.dueOn), next.dueOn],
      ["Note", now.note, next.note],
      ["Program", now.program, next.program],
    ]);
    if (lines.length === 0 && next.assigneeId === now.assigneeId)
      return done(NOTHING_NEW);
    return withLines(
      await fromActionState(
        await updateTask(task_id, next),
        `Saved the task “${next.title}”. ${notified(user.id, name, [next.assigneeId, now.assigneeId])}`,
      ),
      lines,
    );
  },
});

const setProgress = defineTool({
  name: "set_marketing_task_progress",
  title: "Move a marketing task along",
  description:
    "Sets how far along a content-plan task is, marks it done or reopens it. For whoever has it, whoever set it, Marketing's lead and admins. Finishing (done true, or 100 percent) and reopening notify the other side; other steps tell nobody. A reopened task goes back to 90 percent at most.",
  group: "marketing",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      task_id: taskId,
      percent: z
        .number()
        .int()
        .min(0)
        .max(100)
        .multipleOf(5)
        .optional()
        .describe(
          "0 to 100 in steps of 5, on a task that isn't done. Send this or done, not both.",
        ),
      done: z
        .boolean()
        .optional()
        .describe("true: finished. false: reopen it."),
    })
    .strict(),
  available: worksInPlan,
  run: async (_ctx, { task_id, percent, done: finished }) => {
    const read = () =>
      prisma.marketingTask.findUnique({
        where: { id: task_id },
        select: { title: true, completedAt: true, percent: true },
      });
    const now = await read();
    if (!now) return refused(NOT_FOUND, "task_id");
    if ((percent === undefined) === (finished === undefined))
      return refused("Send percent or done, one of the two.");
    // The website shows no slider on a finished task, only the way to reopen it.
    if (percent !== undefined && percent < 100 && now.completedAt)
      return refused("It is done. Send done false first to reopen it.");
    return fromActionState(
      percent === undefined
        ? await setTaskDone(task_id, finished === true)
        : await setTaskProgress(task_id, percent),
      async () => {
        const after = await read();
        return done(
          after?.completedAt
            ? `“${now.title}” is done.`
            : `“${now.title}” is open, at ${after?.percent} percent. It was at ${now.percent}.`,
        );
      },
    );
  },
});

const deleteATask = defineTool({
  name: "delete_marketing_task",
  title: "Take back a marketing task",
  description:
    "Withdraws a task from the content plan for good: it disappears for the person who has it too, and they are notified. Only for whoever set it, Marketing's lead and admins.",
  group: "marketing",
  kind: "destructive",
  input: z.object({ task_id: taskId }).strict(),
  available: worksInPlan,
  run: async ({ user }, { task_id }) => {
    const now = await prisma.marketingTask.findUnique({
      where: { id: task_id },
      select: { title: true, assigneeId: true },
    });
    if (!now) return refused(NOT_FOUND, "task_id");
    const name = await namesFor([now.assigneeId]);
    return fromActionState(
      await deleteTask(task_id),
      `Took back the task “${now.title}”. ${notified(user.id, name, [now.assigneeId])}`,
    );
  },
});

export const taskTools: AnyTool[] = [
  createTask,
  updateATask,
  setProgress,
  deleteATask,
];
