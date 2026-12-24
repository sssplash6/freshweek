import * as z from "zod";

import {
  deletePost,
  markPostPublished,
  schedulePost,
  unpublishPost,
  updatePost,
} from "@/app/marketing/actions";
import { canPostFrom } from "@/lib/contentPlan";
import {
  MAX_POST_CAPTION,
  MAX_POST_TITLE,
  POST_PLATFORMS,
} from "@/lib/marketing";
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
import { whatChanged, withLines } from "@/lib/mcp/tools/changes";
import {
  asStored,
  clearable,
  isEmpty,
  moment,
  NOTHING_NEW,
  orStored,
  planLink,
  planTime,
  program,
  whenWords,
  worksInPlan,
} from "@/lib/mcp/tools/marketing/fields";
import { prisma } from "@/lib/prisma";

/** The posting calendar: what goes out, on which channels, and when. */

const postId = id("The post, from get_content_plan.");
const title = z.string().trim().min(1).max(MAX_POST_TITLE);
const platforms = z.array(z.enum(POST_PLATFORMS));
const caption = z.string().trim().max(MAX_POST_CAPTION);
const shoot = clearable(
  id(
    "The shoot it comes from: one with offered_for_posts in get_content_plan. null for none.",
  ),
);

/** The form offers a shoot still ahead or reported lately, and keeps the one a post already has. */
async function wrongShoot(
  shootId: string | null | undefined,
  current: string | null = null,
): Promise<ToolResult | null> {
  if (!shootId || shootId === current) return null;
  const found = await prisma.contentShoot.findUnique({
    where: { id: shootId },
    select: { shootAt: true, reportedAt: true },
  });
  if (!found) return refused(NOT_FOUND, "shoot_id");
  return canPostFrom(found)
    ? null
    : refused(
        "That shoot is too old: a post can come from one not reported yet, or filmed in the last 90 days.",
        "shoot_id",
      );
}

const PUBLISHED =
  "It is marked published, so only its link can change. Take the mark off with set_post_published first.";

const scheduleAPost = defineTool({
  name: "schedule_post",
  title: "Schedule a post",
  description:
    "Puts a post on the content plan's posting calendar. It is an entry in the plan only: nothing is ever published on a social network from here. Nobody is told.",
  group: "marketing",
  keywords: "publish instagram telegram plan",
  kind: "write",
  input: z
    .object({
      title: title.describe("What goes out, up to 200 characters."),
      date: day("The day it goes out."),
      time: planTime("When it goes out."),
      platforms: platforms.default([]).describe("The channels it goes out on."),
      caption: caption
        .optional()
        .describe("The caption or a brief, up to 2,200 characters."),
      shoot_id: shoot,
      program,
    })
    .strict(),
  available: worksInPlan,
  run: async ({ user }, given) => {
    const wrong = await wrongShoot(given.shoot_id);
    if (wrong) return wrong;
    return fromActionState(
      await schedulePost({
        title: given.title,
        date: given.date,
        time: given.time,
        platforms: given.platforms,
        caption: given.caption,
        shootId: given.shoot_id,
        program: given.program,
      }),
      async () => {
        const post = await prisma.contentPost.findFirst({
          where: { createdById: user.id, title: asStored(given.title) },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        });
        return done(
          `Scheduled “${given.title}” for ${given.date}, ${given.time}.`,
          { post_id: post?.id },
        );
      },
    );
  },
});

const updateAPost = defineTool({
  name: "update_post",
  title: "Edit a post",
  description:
    "Changes a post on the posting calendar. A field left out stays as it is. Not while it is marked published: then set_post_published changes its link. Nobody is told.",
  group: "marketing",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      post_id: postId,
      title: title.optional().describe("Up to 200 characters."),
      date: day("The day it goes out.").optional(),
      time: planTime("When it goes out.").optional(),
      platforms: platforms
        .optional()
        .describe("All the channels it goes out on, not only new ones."),
      caption: caption
        .nullable()
        .optional()
        .describe("Up to 2,200 characters. null removes it."),
      shoot_id: shoot,
      program,
    })
    .strict(),
  available: worksInPlan,
  run: async (_ctx, { post_id, ...given }) => {
    const now = await prisma.contentPost.findUnique({
      where: { id: post_id },
      select: {
        title: true,
        publishAt: true,
        publishedAt: true,
        platforms: true,
        caption: true,
        shootId: true,
        program: true,
      },
    });
    if (!now) return refused(NOT_FOUND, "post_id");
    if (now.publishedAt) return refused(PUBLISHED);
    if (isEmpty(given)) return refused("Say what to change.");
    const wrong = await wrongShoot(given.shoot_id, now.shootId);
    if (wrong) return wrong;
    const next = {
      title: given.title ? asStored(given.title) : now.title,
      ...moment(now.publishAt, given),
      // In the order the action keeps them in.
      platforms: POST_PLATFORMS.filter((one) =>
        (given.platforms ?? now.platforms).includes(one),
      ),
      caption: orStored(given.caption, now.caption) || null,
      shootId: orStored(given.shoot_id, now.shootId),
      program: orStored(given.program, now.program),
    };
    const shoots = await prisma.contentShoot.findMany({
      where: {
        id: {
          in: [now.shootId, next.shootId].filter((one) => one !== null),
        },
      },
      select: { id: true, title: true },
    });
    const shootOf = (one: string | null) =>
      one && (shoots.find(({ id }) => id === one)?.title ?? one);
    const lines = whatChanged([
      ["Title", now.title, next.title],
      ["When", whenWords(moment(now.publishAt, {})), whenWords(next)],
      ["Channels", now.platforms.join(", "), next.platforms.join(", ")],
      ["Caption", now.caption, next.caption],
      ["Shoot", shootOf(now.shootId), shootOf(next.shootId)],
      ["Program", now.program, next.program],
    ]);
    if (lines.length === 0 && next.shootId === now.shootId)
      return done(NOTHING_NEW);
    return withLines(
      await fromActionState(
        await updatePost(post_id, next),
        `Saved the post “${next.title}”.`,
      ),
      lines,
    );
  },
});

const setPublished = defineTool({
  name: "set_post_published",
  title: "Mark a post published or not",
  description:
    "Records on the content plan that a post is out, with the link to it, or takes that mark back. With published true on one already marked, it changes the link and keeps the time. With false, the post returns to the calendar and its link is dropped. Nothing is published or taken down on a social network, and nobody is told.",
  group: "marketing",
  keywords: "publish posted instagram",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      post_id: postId,
      published: z.boolean().describe("true: it is out. false: it is not."),
      post_url: clearable(
        planLink(
          "Where the live post is; only with published true. Left out, it stays; null removes it.",
        ),
      ),
    })
    .strict(),
  available: worksInPlan,
  run: async (_ctx, { post_id, published, post_url }) => {
    const now = await prisma.contentPost.findUnique({
      where: { id: post_id },
      select: { title: true, publishedAt: true, postUrl: true },
    });
    if (!now) return refused(NOT_FOUND, "post_id");
    const postUrl = orStored(post_url, now.postUrl);
    if (published && now.publishedAt && postUrl === now.postUrl)
      return done("It was already marked published, so nothing changed.");
    if (published)
      return withLines(
        await fromActionState(
          await markPostPublished(post_id, { postUrl }),
          now.publishedAt
            ? `Saved the link of “${now.title}”.`
            : `Marked “${now.title}” published.`,
        ),
        whatChanged([["Link", now.postUrl, postUrl]]),
      );
    if (post_url)
      return refused("A link goes only with published true.", "post_url");
    if (!now.publishedAt)
      return done("It wasn't marked published, so nothing changed.");
    return fromActionState(
      await unpublishPost(post_id),
      `“${now.title}” is no longer marked published, and is back on the calendar.${now.postUrl ? ` Its link was dropped: ${now.postUrl}` : ""}`,
    );
  },
});

const deleteAPost = defineTool({
  name: "delete_post",
  title: "Remove a post",
  description:
    "Takes a post off the posting calendar for good, its caption with it. Not while it is marked published. Nothing is taken down on a social network, and nobody is told.",
  group: "marketing",
  kind: "destructive",
  input: z.object({ post_id: postId }).strict(),
  available: worksInPlan,
  run: async (_ctx, { post_id }) => {
    const now = await prisma.contentPost.findUnique({
      where: { id: post_id },
      select: { title: true, publishedAt: true },
    });
    if (!now) return refused(NOT_FOUND, "post_id");
    if (now.publishedAt) return refused(PUBLISHED);
    return fromActionState(
      await deletePost(post_id),
      `Removed “${now.title}” from the calendar.`,
    );
  },
});

export const postTools: AnyTool[] = [
  scheduleAPost,
  updateAPost,
  setPublished,
  deleteAPost,
];
