import * as z from "zod";

import {
  deleteShoot,
  fileShootReport,
  planShoot,
  updateShoot,
} from "@/app/marketing/actions";
import { MAX_LOCATION, MAX_SHOOT_TITLE } from "@/lib/marketing";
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
  moment,
  namesFor,
  NOTHING_NEW,
  notified,
  orStored,
  planLink,
  planTime,
  program,
  whenWords,
  worksInPlan,
} from "@/lib/mcp/tools/marketing/fields";
import { prisma } from "@/lib/prisma";

/** The production calendar: what gets filmed, when, where and by whom. */

const shootId = id("The shoot, from get_content_plan.");
const title = z.string().trim().min(1).max(MAX_SHOOT_TITLE);
const location = z.string().trim().min(1).max(MAX_LOCATION);
/** The website sets no limit. Past this a list of shoots would be too long to send. */
const brief = z.string().trim().max(10_000);
const assignee = clearable(
  id(
    "Who films it: somebody in Marketing, from team in get_content_plan. null for nobody.",
  ),
);

const planAShoot = defineTool({
  name: "plan_shoot",
  title: "Plan a shoot",
  description:
    "Puts a shoot on the content plan's production calendar. Whoever is to film it is notified now, and reminded in the app and by email 24 hours before.",
  group: "marketing",
  keywords: "filming video schedule",
  kind: "write",
  input: z
    .object({
      title: title.describe("What is being filmed, up to 120 characters."),
      date: day("The day of the shoot."),
      time: planTime("When it starts."),
      location: location.describe("Where, up to 120 characters."),
      assignee_id: assignee,
      brief: brief
        .optional()
        .describe(
          "Shot list, who to bring, what to wear. Longer than 10,000 characters only on the website.",
        ),
      program,
    })
    .strict(),
  available: worksInPlan,
  run: async ({ user }, given) => {
    const assigneeId = given.assignee_id ?? null;
    return fromActionState(
      await planShoot({
        title: given.title,
        date: given.date,
        time: given.time,
        location: given.location,
        assigneeId,
        note: given.brief,
        program: given.program,
      }),
      async () => {
        const shoot = await prisma.contentShoot.findFirst({
          where: { createdById: user.id, title: asStored(given.title) },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        });
        return done(
          `Planned “${given.title}” for ${given.date}, ${given.time}. ${notified(user.id, await namesFor([assigneeId]), [assigneeId])}`,
          { shoot_id: shoot?.id },
        );
      },
    );
  },
});

const updateAShoot = defineTool({
  name: "update_shoot",
  title: "Edit a shoot",
  description:
    "Changes a planned shoot. A field left out stays as it is. Whoever films it is notified when the day, time, place or person changes, somebody taken off it too, and a new day, time or person gets a new reminder. Not once its report is filed.",
  group: "marketing",
  keywords: "postpone reschedule filming video",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      shoot_id: shootId,
      title: title.optional().describe("Up to 120 characters."),
      date: day("The day of the shoot.").optional(),
      time: planTime("When it starts.").optional(),
      location: location.optional().describe("Up to 120 characters."),
      assignee_id: assignee,
      brief: brief
        .nullable()
        .optional()
        .describe("The brief for whoever films it. null removes it."),
      program,
    })
    .strict(),
  available: worksInPlan,
  run: async ({ user }, { shoot_id, ...given }) => {
    const now = await prisma.contentShoot.findUnique({
      where: { id: shoot_id },
      select: {
        reportedAt: true,
        title: true,
        shootAt: true,
        location: true,
        assigneeId: true,
        note: true,
        program: true,
      },
    });
    if (!now) return refused(NOT_FOUND, "shoot_id");
    if (isEmpty(given)) return refused("Say what to change.");
    const next = {
      title: given.title ? asStored(given.title) : now.title,
      ...moment(now.shootAt, given),
      location: given.location ? asStored(given.location) : now.location,
      assigneeId: orStored(given.assignee_id, now.assigneeId),
      note: orStored(given.brief, now.note) || null,
      program: orStored(given.program, now.program),
    };
    const name = await namesFor([now.assigneeId, next.assigneeId]);
    const was = whenWords(moment(now.shootAt, {}));
    const moved = was !== whenWords(next) || next.location !== now.location;
    const reassigned = next.assigneeId !== now.assigneeId;
    const lines = whatChanged([
      ["Title", now.title, next.title],
      ["When", was, whenWords(next)],
      ["Where", now.location, next.location],
      ["Who films it", name(now.assigneeId), name(next.assigneeId)],
      ["Brief", now.note, next.note],
      ["Program", now.program, next.program],
    ]);
    // A reported one is refused by the action, whatever was asked of it.
    if (lines.length === 0 && !reassigned && !now.reportedAt)
      return done(NOTHING_NEW);
    return withLines(
      await fromActionState(
        await updateShoot(shoot_id, next),
        `Saved the shoot “${next.title}”. ${notified(
          user.id,
          name,
          reassigned
            ? [next.assigneeId, now.assigneeId]
            : moved
              ? [next.assigneeId]
              : [],
        )}`,
      ),
      lines,
    );
  },
});

const fileReport = defineTool({
  name: "file_shoot_report",
  title: "File a shoot's report",
  description:
    "Files the links to what was filmed, once the shoot's time has passed: the finished content, the raw materials, or one now and the other later. It also changes the links of a filed report. A link left out stays; one has to remain. Whoever planned the shoot and whoever films it are notified. A shoot with a report can't be edited or called off any more.",
  group: "marketing",
  // Filing it locks the shoot for good, and a link it replaces is not kept.
  kind: "destructive",
  idempotent: true,
  input: z
    .object({
      shoot_id: shootId,
      finished_url: clearable(
        planLink(
          "The finished content, usually on Google Drive. null removes it.",
        ),
      ),
      raw_url: clearable(
        planLink(
          "The raw materials, usually on Google Drive. null removes it.",
        ),
      ),
    })
    .strict(),
  available: worksInPlan,
  run: async ({ user }, { shoot_id, ...given }) => {
    const now = await prisma.contentShoot.findUnique({
      where: { id: shoot_id },
      select: {
        title: true,
        finishedUrl: true,
        rawUrl: true,
        reportedAt: true,
        createdById: true,
        assigneeId: true,
      },
    });
    if (!now) return refused(NOT_FOUND, "shoot_id");
    if (isEmpty(given)) return refused("Send finished_url, raw_url or both.");
    const next = {
      finishedUrl: orStored(given.finished_url, now.finishedUrl),
      rawUrl: orStored(given.raw_url, now.rawUrl),
    };
    const lines = whatChanged([
      ["Finished content", now.finishedUrl, next.finishedUrl],
      ["Raw materials", now.rawUrl, next.rawUrl],
    ]);
    if (now.reportedAt && lines.length === 0) return done(NOTHING_NEW);
    // Later on, only a link where there was none is news.
    const news =
      !now.reportedAt ||
      (!now.finishedUrl && next.finishedUrl) ||
      (!now.rawUrl && next.rawUrl);
    const name = await namesFor([now.createdById, now.assigneeId]);
    return withLines(
      await fromActionState(
        await fileShootReport(shoot_id, next),
        `${now.reportedAt ? `Saved the links of “${now.title}”.` : `Filed the report for “${now.title}”.`} ${notified(user.id, name, news ? [now.createdById, now.assigneeId] : [])}`,
      ),
      now.reportedAt ? lines : [],
    );
  },
});

const callOffShoot = defineTool({
  name: "delete_shoot",
  title: "Call off a shoot",
  description:
    "Takes a planned shoot off the calendar for good. Whoever was to film it is notified. Posts planned from it stay on the posting calendar, no longer tied to it. Not once its report is filed.",
  group: "marketing",
  kind: "destructive",
  input: z.object({ shoot_id: shootId }).strict(),
  available: worksInPlan,
  run: async ({ user }, { shoot_id }) => {
    const now = await prisma.contentShoot.findUnique({
      where: { id: shoot_id },
      select: { title: true, shootAt: true, assigneeId: true },
    });
    if (!now) return refused(NOT_FOUND, "shoot_id");
    const name = await namesFor([now.assigneeId]);
    return fromActionState(
      await deleteShoot(shoot_id),
      `Called off “${now.title}”, planned for ${whenWords(moment(now.shootAt, {}))}. ${notified(user.id, name, [now.assigneeId])}`,
    );
  },
});

export const shootTools: AnyTool[] = [
  planAShoot,
  updateAShoot,
  fileReport,
  callOffShoot,
];
