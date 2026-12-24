import { beforeEach, describe, expect, it, vi } from "vitest";

import { tashkentHm, tashkentYmd } from "@/lib/marketing";
import { forgetHits } from "@/lib/mcp/limits";
import { NOT_YOURS } from "@/lib/mcp/run";
import { TOOLS } from "@/lib/mcp/tools";
import { prisma } from "@/lib/prisma";
import { aPerson, anEmail, callTool, wordsOf } from "@/test/mcp";
import type { Prisma, User } from "@/generated/prisma/client";

const mails = vi.hoisted(() => [] as { to: string }[]);

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
vi.mock("@/lib/email", () => ({
  sendEmail: async (mail: { to: string }) => {
    mails.push(mail);
    return true;
  },
}));

let marketing: string;
beforeEach(async () => {
  forgetHits();
  mails.length = 0;
  vi.stubEnv("ADMIN_EMAILS", "");
  const made = await prisma.department.create({ data: { name: "Marketing" } });
  marketing = made.id;
});

const inMarketing = (name = "Mira", role: "LEAD" | "MEMBER" = "MEMBER") =>
  aPerson({ name, role, departmentId: marketing });

const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY);

const aShoot = (more: Partial<Prisma.ContentShootUncheckedCreateInput> = {}) =>
  prisma.contentShoot.create({
    data: {
      title: "Open day",
      shootAt: inDays(3),
      location: "Studio",
      note: "Bring lights",
      program: "SAT",
      ...more,
    },
  });
const aPost = (more: Partial<Prisma.ContentPostUncheckedCreateInput> = {}) =>
  prisma.contentPost.create({
    data: {
      title: "Reel",
      publishAt: inDays(4),
      platforms: ["instagram"],
      caption: "Come along",
      program: "SAT",
      ...more,
    },
  });
const aTask = (
  assigneeId: string,
  more: Partial<Prisma.MarketingTaskUncheckedCreateInput> = {},
) =>
  prisma.marketingTask.create({
    data: { title: "Cut the reel", note: "Vertical", assigneeId, ...more },
  });

const shootNow = (id: string) =>
  prisma.contentShoot.findUniqueOrThrow({ where: { id } });
const postNow = (id: string) =>
  prisma.contentPost.findUniqueOrThrow({ where: { id } });
const taskNow = (id: string) =>
  prisma.marketingTask.findUniqueOrThrow({ where: { id } });
const toldOf = async (user: User) =>
  (
    await prisma.notification.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: "asc" },
    })
  ).map((one) => one.message);

const plan = async (user: User, args: object = {}) => {
  const result = await callTool(user, "get_content_plan", args);
  expect(result.isError).toBeFalsy();
  return result.structuredContent!;
};
const titles = (list: unknown) =>
  (list as { title: string }[]).map((one) => one.title);

describe("who may use the content plan", () => {
  const writes = TOOLS.filter(
    (tool) => tool.group === "marketing" && tool.kind !== "read",
  );

  it("is Marketing's to change, any lead's to read and nobody else's", async () => {
    const me = await inMarketing();
    const shoot = await aShoot();
    const post = await aPost();
    const task = await aTask(me.id);
    const outsider = await aPerson();
    const otherLead = await aPerson({ role: "LEAD" });

    expect(wordsOf(await callTool(outsider, "get_content_plan"))).toBe(
      NOT_YOURS,
    );
    expect(await plan(otherLead)).toMatchObject({
      you: { can_change_the_plan: false, can_change_everyones_tasks: false },
    });
    expect((await plan(otherLead, { part: "tasks" })).tasks).toMatchObject([
      { you_can_edit: false, you_can_set_progress: false },
    ]);

    expect(writes).toHaveLength(12);
    const ids = { shoot_id: shoot.id, post_id: post.id, task_id: task.id };
    for (const user of [outsider, otherLead])
      for (const tool of writes)
        expect([tool.name, wordsOf(await callTool(user, tool, ids))]).toEqual([
          tool.name,
          NOT_YOURS,
        ]);
    expect(await shootNow(shoot.id)).toEqual(shoot);
    expect(await postNow(post.id)).toEqual(post);
    expect(await taskNow(task.id)).toEqual(task);
  });

  it("says the same of every id that is nothing", async () => {
    const me = await inMarketing();
    for (const [name, args] of [
      ["update_shoot", { shoot_id: "none", title: "x" }],
      ["file_shoot_report", { shoot_id: "none", raw_url: "https://x.test" }],
      ["delete_shoot", { shoot_id: "none" }],
      ["update_post", { post_id: "none", title: "x" }],
      ["set_post_published", { post_id: "none", published: false }],
      ["delete_post", { post_id: "none" }],
      ["update_marketing_task", { task_id: "none", title: "x" }],
      ["set_marketing_task_progress", { task_id: "none", done: true }],
      ["delete_marketing_task", { task_id: "none" }],
    ] as const) {
      const result = await callTool(me, name, args);
      expect([name, result.isError, wordsOf(result)]).toEqual([
        name,
        true,
        expect.stringContaining("nothing with that id"),
      ]);
    }
  });
});

describe("get_content_plan", () => {
  it("counts what is ahead and what is late, and names the team by id", async () => {
    const me = await inMarketing("Mira");
    const next = await aShoot();
    await aShoot({ shootAt: inDays(-1) });
    await aShoot({ shootAt: inDays(30) });
    await aPost();
    await aPost({ publishAt: inDays(-1) });
    await aTask(me.id, { dueOn: new Date("2026-01-01") });
    const answer = await plan(me);
    expect(answer).toMatchObject({
      you: { in_marketing: true, can_change_everyones_tasks: false },
      team: [{ id: me.id, name: "Mira" }],
      shoots: {
        next_7_days: 1,
        waiting_for_a_report: 1,
        next: { id: next.id },
      },
      posts: { next_7_days: 1, past_their_time_and_not_marked_published: 1 },
      your_open_tasks: { total: 1, overdue: 1 },
    });
    expect(JSON.stringify(answer)).not.toContain(me.email);
  });

  it("lists by state, program, day and words, a page at a time", async () => {
    const me = await inMarketing("Mira");
    await aShoot({ title: "Ahead", assigneeId: me.id });
    await aShoot({ title: "Filmed", shootAt: inDays(-2), program: null });
    await aShoot({
      title: "Old",
      shootAt: inDays(-200),
      reportedAt: inDays(-199),
      finishedUrl: "https://drive.test/old",
    });
    await aShoot({
      title: "Lately",
      shootAt: inDays(-20),
      reportedAt: inDays(-19),
      rawUrl: "https://drive.test/raw",
    });
    const shoots = async (args: object = {}) =>
      plan(me, { part: "shoots", ...args });
    const list = async (args: object = {}) =>
      titles((await shoots(args)).shoots);

    expect(await list()).toEqual(["Filmed", "Ahead"]);
    expect(await list({ state: "finished" })).toEqual(["Lately", "Old"]);
    expect(await list({ state: "all" })).toEqual([
      "Old",
      "Lately",
      "Filmed",
      "Ahead",
    ]);
    expect(await list({ program: "none" })).toEqual(["Filmed"]);
    expect(await list({ query: "mira" })).toEqual(["Ahead"]);
    expect(
      await list({
        state: "all",
        from: tashkentYmd(inDays(-30)),
        to: tashkentYmd(inDays(-5)),
      }),
    ).toEqual(["Lately"]);
    expect(await shoots({ state: "all", limit: 3 })).toMatchObject({
      total: 4,
      next_offset: 3,
    });
    // What the post form offers: not the one from long ago.
    const offered = (await shoots({ state: "all" })).shoots as {
      offered_for_posts: boolean;
    }[];
    expect(offered.map((s) => s.offered_for_posts)).toEqual([
      false,
      true,
      true,
      true,
    ]);
  });

  it("tells one's own tasks from those one set, and says who may change them", async () => {
    const [me, mate] = [await inMarketing("Mira"), await inMarketing("Otabek")];
    await aTask(me.id, { title: "For me", createdById: mate.id });
    await aTask(mate.id, { title: "By me", createdById: me.id });
    await aTask(mate.id, { title: "Neither", createdById: mate.id });
    const list = async (whose: string) =>
      (await plan(me, { part: "tasks", whose })).tasks as object[];
    expect(await list("mine")).toMatchObject([
      { title: "For me", you_can_edit: false, you_can_set_progress: true },
    ]);
    expect(await list("set_by_me")).toMatchObject([
      { title: "By me", you_can_edit: true, you_can_set_progress: true },
    ]);
    expect(await list("everyone")).toHaveLength(3);
    for (const wrong of [{ part: "posts", whose: "mine" }, { query: "reel" }])
      expect((await callTool(me, "get_content_plan", wrong)).isError).toBe(
        true,
      );
  });

  it("sends a coming shoot's reminder once, as the page does", async () => {
    const [me, mate] = [await inMarketing(), await inMarketing()];
    await aShoot({ shootAt: inDays(0.5), assigneeId: mate.id });
    await plan(me);
    await plan(me);
    expect(mails.map((mail) => mail.to)).toEqual([mate.email]);
    expect(await toldOf(mate)).toHaveLength(1);
  });

  it("sends a full page of the longest posts", async () => {
    const me = await inMarketing();
    for (let i = 0; i < 16; i++)
      await aPost({
        title: "t".repeat(200),
        caption: "c".repeat(2200),
        platforms: ["instagram", "tiktok", "youtube", "telegram"],
      });
    const result = await callTool(me, "get_content_plan", { part: "posts" });
    expect(result.isError).toBeFalsy();
    expect(wordsOf(result)).toContain('"next_offset":15');
  });
});

describe("shoots", () => {
  it("plans one in Tashkent time and tells whoever films it", async () => {
    const [me, mate] = [await inMarketing(), await inMarketing()];
    const args = {
      title: "Student  story",
      date: "2030-05-04",
      time: "10:00",
      location: "Campus",
      assignee_id: mate.id,
      program: "AP",
    };
    const result = await callTool(me, "plan_shoot", args);
    const { shoot_id } = result.structuredContent as { shoot_id: string };
    expect(await shootNow(shoot_id)).toMatchObject({
      title: "Student story",
      shootAt: new Date("2030-05-04T05:00:00Z"),
      assigneeId: mate.id,
      createdById: me.id,
      program: "AP",
    });
    expect(await toldOf(mate)).toHaveLength(1);

    const outsider = await aPerson();
    for (const wrong of [
      { assignee_id: outsider.id },
      { date: "2030-02-31" },
      { time: "24:00" },
    ])
      expect(
        (await callTool(me, "plan_shoot", { ...args, ...wrong })).isError,
      ).toBe(true);
    expect(await prisma.contentShoot.count()).toBe(1);
  });

  it("keeps what an edit leaves out, and clears only what is null", async () => {
    const [me, mate] = [await inMarketing(), await inMarketing()];
    const shoot = await aShoot({
      assigneeId: mate.id,
      shootAt: new Date("2030-05-04T05:00:00Z"),
      reminderSentAt: new Date(),
    });
    const edit = (args: object) =>
      callTool(me, "update_shoot", { shoot_id: shoot.id, ...args });
    await edit({ title: "Renamed" });
    expect(await shootNow(shoot.id)).toMatchObject({
      ...shoot,
      title: "Renamed",
      updatedAt: expect.any(Date),
    });
    expect(await toldOf(mate)).toEqual([]);

    await edit({ time: "12:30" });
    expect(await shootNow(shoot.id)).toMatchObject({
      shootAt: new Date("2030-05-04T07:30:00Z"),
      location: "Studio",
      reminderSentAt: null,
    });
    expect(await toldOf(mate)).toHaveLength(1);

    // What is so already is not saved, and nobody hears of it.
    const same = await edit({ time: "12:30", title: " Renamed " });
    expect(wordsOf(same)).toMatch(/^Nothing to change/);
    expect(await toldOf(mate)).toHaveLength(1);
    const words = wordsOf(await edit({ time: "13:00", location: "Roof" }));
    expect(words).toContain("Saved the shoot “Renamed”. Mira was notified.");
    expect(words).toContain(
      "When: “2030-05-04 12:30” before, “2030-05-04 13:00” now.",
    );
    expect(words).toContain("Where: “Studio” before, “Roof” now.");

    await edit({ brief: null, assignee_id: null, program: null });
    expect(await shootNow(shoot.id)).toMatchObject({
      title: "Renamed",
      note: null,
      assigneeId: null,
      program: null,
    });
    expect((await edit({})).isError).toBe(true);
  });

  it("files a report after the shoot, and never loses the link not mentioned", async () => {
    const [me, mate] = [await inMarketing(), await inMarketing()];
    const shoot = await aShoot({ createdById: mate.id });
    const file = (args: object) =>
      callTool(me, "file_shoot_report", { shoot_id: shoot.id, ...args });
    expect(
      wordsOf(await file({ raw_url: "https://drive.test/raw" })),
    ).toContain("hasn't happened yet");
    await prisma.contentShoot.update({
      where: { id: shoot.id },
      data: { shootAt: inDays(-1) },
    });
    expect(wordsOf(await file({ raw_url: "drive" }))).toContain("full link");
    expect(wordsOf(await file({ raw_url: "https://drive.test/raw" }))).toBe(
      "Filed the report for “Open day”. Mira was notified.",
    );
    await file({ finished_url: "https://drive.test/done" });
    expect(await shootNow(shoot.id)).toMatchObject({
      rawUrl: "https://drive.test/raw",
      finishedUrl: "https://drive.test/done",
      reportedById: me.id,
    });
    // The link it takes away is kept nowhere else.
    expect(wordsOf(await file({ raw_url: null }))).toBe(
      "Saved the links of “Open day”. Nobody else was notified.\nRaw materials: “https://drive.test/raw” before, nothing now.",
    );
    expect((await file({ finished_url: null })).isError).toBe(true);
    expect(await shootNow(shoot.id)).toMatchObject({
      rawUrl: null,
      finishedUrl: "https://drive.test/done",
    });
    expect(await toldOf(mate)).toHaveLength(2);

    for (const [name, args] of [
      ["update_shoot", { title: "x" }],
      ["delete_shoot", {}],
    ] as const)
      expect(
        (await callTool(me, name, { shoot_id: shoot.id, ...args })).isError,
      ).toBe(true);
  });

  it("calls one off, tells whoever films it, and leaves its posts", async () => {
    const [me, mate] = [await inMarketing(), await inMarketing()];
    const shoot = await aShoot({ assigneeId: mate.id });
    const post = await aPost({ shootId: shoot.id });
    await callTool(me, "delete_shoot", { shoot_id: shoot.id });
    expect(await prisma.contentShoot.count()).toBe(0);
    expect((await postNow(post.id)).shootId).toBeNull();
    expect(await toldOf(mate)).toHaveLength(1);
  });
});

describe("posts", () => {
  it("schedules one, from a shoot the form would offer", async () => {
    const me = await inMarketing();
    const [shoot, old] = [
      await aShoot(),
      await aShoot({ shootAt: inDays(-100), reportedAt: inDays(-99) }),
    ];
    const schedule = (more: object) =>
      callTool(me, "schedule_post", {
        title: "Reel",
        date: "2030-05-04",
        time: "18:00",
        platforms: ["tiktok", "instagram"],
        ...more,
      });
    expect(wordsOf(await schedule({ shoot_id: old.id }))).toContain("too old");
    expect(wordsOf(await schedule({ shoot_id: "none" }))).toContain(
      "nothing with that id",
    );
    expect((await schedule({ platforms: ["myspace"] })).isError).toBe(true);
    const { post_id } = (await schedule({ shoot_id: shoot.id }))
      .structuredContent as { post_id: string };
    expect(await postNow(post_id)).toMatchObject({
      publishAt: new Date("2030-05-04T13:00:00Z"),
      platforms: ["instagram", "tiktok"],
      shootId: shoot.id,
      publishedAt: null,
    });
    expect(await prisma.contentPost.count()).toBe(1);
  });

  it("keeps what an edit leaves out, an old shoot too", async () => {
    const me = await inMarketing();
    const old = await aShoot({
      shootAt: inDays(-100),
      reportedAt: inDays(-99),
    });
    const post = await aPost({ shootId: old.id });
    const edit = (args: object) =>
      callTool(me, "update_post", { post_id: post.id, ...args });
    await edit({ title: "Renamed", shoot_id: old.id });
    const day = tashkentYmd(inDays(9));
    await edit({ date: day });
    const now = await postNow(post.id);
    expect(now).toMatchObject({
      title: "Renamed",
      platforms: ["instagram"],
      caption: "Come along",
      program: "SAT",
      shootId: old.id,
    });
    expect(tashkentYmd(now.publishAt)).toBe(day);
    expect(tashkentHm(now.publishAt)).toBe(tashkentHm(post.publishAt));
    expect(wordsOf(await edit({ caption: "Come along", date: day }))).toMatch(
      /^Nothing to change/,
    );
    const words = wordsOf(
      await edit({ caption: null, shoot_id: null, platforms: [] }),
    );
    expect(words).toContain("Caption: “Come along” before, nothing now.");
    expect(words).toContain("Shoot: “Open day” before, nothing now.");
    expect(await postNow(post.id)).toMatchObject({
      title: "Renamed",
      caption: null,
      shootId: null,
      platforms: [],
    });
  });

  it("marks one published, and lets nothing but the link change until that is undone", async () => {
    const me = await inMarketing();
    const post = await aPost();
    const mark = (args: object) =>
      callTool(me, "set_post_published", { post_id: post.id, ...args });
    await mark({ published: true, post_url: "https://t.me/x/1" });
    const { publishedAt } = await postNow(post.id);
    expect(publishedAt).not.toBeNull();
    await mark({ published: true });
    expect(await postNow(post.id)).toMatchObject({
      publishedAt,
      postUrl: "https://t.me/x/1",
    });
    await mark({ published: true, post_url: "https://t.me/x/2" });
    expect(await postNow(post.id)).toMatchObject({
      publishedAt,
      postUrl: "https://t.me/x/2",
    });

    for (const [name, args] of [
      ["update_post", { title: "x" }],
      ["delete_post", {}],
    ] as const)
      expect(
        wordsOf(await callTool(me, name, { post_id: post.id, ...args })),
      ).toContain("marked published");
    expect(wordsOf(await mark({ published: false }))).toContain(
      "Its link was dropped: https://t.me/x/2",
    );
    expect(await postNow(post.id)).toMatchObject({
      publishedAt: null,
      postUrl: null,
    });
    expect(wordsOf(await mark({ published: false }))).toContain(
      "nothing changed",
    );
    await callTool(me, "delete_post", { post_id: post.id });
    expect(await prisma.contentPost.count()).toBe(0);
  });
});

describe("tasks", () => {
  it("hands one to a teammate and nobody else", async () => {
    const [me, mate] = [await inMarketing(), await inMarketing("Otabek")];
    const outsider = await aPerson();
    const give = (assignee_id: string) =>
      callTool(me, "create_marketing_task", {
        title: "Cut it",
        assignee_id,
        due: "2030-05-04",
      });
    expect(wordsOf(await give(outsider.id))).toContain(
      "isn't in the marketing department",
    );
    const result = await give(mate.id);
    expect(wordsOf(result)).toContain("Handed “Cut it” to Otabek.");
    expect(
      await taskNow(result.structuredContent!.task_id as string),
    ).toMatchObject({
      assigneeId: mate.id,
      createdById: me.id,
      dueOn: new Date("2030-05-04"),
    });
    expect(await toldOf(mate)).toHaveLength(1);
  });

  it("is changed by who set it, Marketing's lead or an admin, and keeps what is left out", async () => {
    const [setter, mate] = [
      await inMarketing("Sana"),
      await inMarketing("Otabek"),
    ];
    const lead = await inMarketing("Lead", "LEAD");
    const email = anEmail();
    vi.stubEnv("ADMIN_EMAILS", email);
    const admin = await aPerson({ email });
    const task = await aTask(mate.id, {
      createdById: setter.id,
      dueOn: new Date("2030-05-04"),
      program: "AP",
    });
    const edit = (user: User, args: object) =>
      callTool(user, "update_marketing_task", { task_id: task.id, ...args });
    expect(wordsOf(await edit(mate, { title: "Mine" }))).toBe(
      "Only the person who set this task can change it.",
    );
    expect(
      (await callTool(mate, "delete_marketing_task", { task_id: task.id }))
        .isError,
    ).toBe(true);
    await edit(setter, { title: "One" });
    expect(await taskNow(task.id)).toMatchObject({
      title: "One",
      note: "Vertical",
      dueOn: new Date("2030-05-04"),
      program: "AP",
      assigneeId: mate.id,
    });
    await edit(lead, { due: null });
    const toMate = await toldOf(mate);
    expect(wordsOf(await edit(lead, { title: "One", due: null }))).toMatch(
      /^Nothing to change/,
    );
    expect(await toldOf(mate)).toEqual(toMate);
    const handed = wordsOf(
      await edit(admin, { note: null, assignee_id: setter.id }),
    );
    expect(handed).toContain("Sana and Otabek were notified.");
    expect(handed).toContain("Who has it: “Otabek” before, “Sana” now.");
    expect(await taskNow(task.id)).toMatchObject({
      title: "One",
      note: null,
      dueOn: null,
      assigneeId: setter.id,
    });
    const before = await toldOf(setter);
    expect((await edit(lead, {})).isError).toBe(true);
    expect(await toldOf(setter)).toEqual(before);
    await callTool(lead, "delete_marketing_task", { task_id: task.id });
    expect(await prisma.marketingTask.count()).toBe(0);
    expect(await toldOf(setter)).toHaveLength(before.length + 1);
  });

  it("moves for the two it concerns, and tells the other side only at the end", async () => {
    const [setter, mate, third] = [
      await inMarketing(),
      await inMarketing(),
      await inMarketing(),
    ];
    const task = await aTask(mate.id, { createdById: setter.id });
    const move = (user: User, args: object) =>
      callTool(user, "set_marketing_task_progress", {
        task_id: task.id,
        ...args,
      });
    expect(wordsOf(await move(third, { percent: 50 }))).toContain(
      "Only the person who set this task",
    );
    await move(mate, { percent: 50 });
    expect(await taskNow(task.id)).toMatchObject({ percent: 50 });
    expect(await toldOf(setter)).toEqual([]);

    expect(wordsOf(await move(mate, { done: true }))).toBe(
      "“Cut the reel” is done.",
    );
    await move(mate, { done: true });
    expect(await taskNow(task.id)).toMatchObject({ percent: 100 });
    expect(await toldOf(setter)).toHaveLength(1);

    expect(wordsOf(await move(setter, { percent: 40 }))).toContain("reopen it");
    expect(wordsOf(await move(setter, { done: false }))).toBe(
      "“Cut the reel” is open, at 90 percent. It was at 100.",
    );
    expect(await toldOf(mate)).toHaveLength(1);
    for (const wrong of [{}, { percent: 10, done: true }, { percent: 33 }])
      expect((await move(mate, wrong)).isError).toBe(true);
  });
});
