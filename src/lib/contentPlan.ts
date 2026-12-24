// Server-only: what the content plan page shows (app/marketing/page.tsx), for
// the page and for anything else that shows the plan. It asks nobody's
// permission: call `contentPlanAccess` first.

import type {
  PostRow,
  ShootOption,
} from "@/app/marketing/_components/PostsPanel";
import type { ShootRow } from "@/app/marketing/_components/ShootsPanel";
import type { TaskRow } from "@/app/marketing/_components/TasksPanel";
import { resolveAvatar } from "@/lib/avatar";
import { formatTimeTz } from "@/lib/dailyReportTypes";
import { formatDateTimeTz, toYmd } from "@/lib/dates";
import {
  addDaysYmd,
  isPostPlatform,
  postState,
  relativeDayLabel,
  shootState,
  taskDue,
  tashkentHm,
  tashkentYmd,
} from "@/lib/marketing";
import {
  isDepartmentLead,
  marketingAccess,
  marketingMembers,
} from "@/lib/marketingAccess";
import { prisma } from "@/lib/prisma";

/** How far back a reported shoot still shows up in the post form's picker. */
const SHOOT_PICKER_DAYS = 90;

/** Whether the post form offers this shoot: still live, or reported and recent. */
export function canPostFrom(
  shoot: { shootAt: Date; reportedAt: Date | null },
  now: Date = new Date(),
): boolean {
  const pickerSince = now.getTime() - SHOOT_PICKER_DAYS * 86_400_000;
  return !shoot.reportedAt || shoot.shootAt.getTime() >= pickerSince;
}

type PersonLite = {
  id: string;
  name: string | null;
  email: string | null;
  avatar: string | null;
};

function toMember(u: PersonLite) {
  const av = resolveAvatar(u.avatar, u.email ?? u.id);
  return {
    id: u.id,
    name: u.name ?? u.email ?? "—",
    emoji: av.emoji,
    bg: av.bg,
  };
}

/** "Today" → "today" mid-sentence; weekday labels keep their capital. */
export function inSentence(label: string) {
  return ["Today", "Tomorrow", "Yesterday"].includes(label)
    ? label.toLowerCase()
    : label;
}

export type PlanAccess = { member: boolean; manager: boolean };

/** What this person may do on the plan. Another department's lead gets neither: they may look. */
export async function contentPlanAccess(user: {
  id: string;
  email?: string | null;
}): Promise<PlanAccess | null> {
  return (
    (await marketingAccess(user)) ??
    ((await isDepartmentLead(user.id))
      ? { member: false, manager: false }
      : null)
  );
}

/** Every shoot, post and task, in the page's groups and order. */
export async function loadContentPlan(
  userId: string,
  access: PlanAccess,
  now: Date = new Date(),
) {
  const todayYmd = tashkentYmd(now);
  const weekEndYmd = addDaysYmd(todayYmd, 6);

  const [members, shoots, posts, tasks] = await Promise.all([
    marketingMembers(),
    prisma.contentShoot.findMany({
      orderBy: { shootAt: "asc" },
      select: {
        id: true,
        title: true,
        shootAt: true,
        location: true,
        note: true,
        program: true,
        finishedUrl: true,
        rawUrl: true,
        reportedAt: true,
        reportedBy: { select: { name: true } },
        assignee: {
          select: { id: true, name: true, email: true, avatar: true },
        },
        _count: { select: { posts: true } },
      },
    }),
    prisma.contentPost.findMany({
      orderBy: { publishAt: "asc" },
      select: {
        id: true,
        title: true,
        publishAt: true,
        publishedAt: true,
        platforms: true,
        caption: true,
        postUrl: true,
        program: true,
        shoot: { select: { id: true, title: true, finishedUrl: true } },
      },
    }),
    prisma.marketingTask.findMany({
      orderBy: [
        { dueOn: { sort: "asc", nulls: "last" } },
        { createdAt: "desc" },
      ],
      select: {
        id: true,
        title: true,
        note: true,
        dueOn: true,
        program: true,
        percent: true,
        completedAt: true,
        createdById: true,
        createdBy: { select: { name: true } },
        assignee: {
          select: { id: true, name: true, email: true, avatar: true },
        },
      },
    }),
  ]);

  const memberViews = members.map(toMember);

  // ----- Shoots -----
  const toShootRow = (s: (typeof shoots)[number]): ShootRow => ({
    id: s.id,
    title: s.title,
    location: s.location,
    note: s.note,
    dateYmd: tashkentYmd(s.shootAt),
    timeHm: tashkentHm(s.shootAt),
    timeLabel: formatTimeTz(s.shootAt),
    dayLabel: relativeDayLabel(tashkentYmd(s.shootAt), todayYmd),
    state: shootState(s, now),
    assignee: s.assignee ? toMember(s.assignee) : null,
    finishedUrl: s.finishedUrl,
    rawUrl: s.rawUrl,
    reportedLabel: s.reportedAt
      ? `Filed${s.reportedBy?.name ? ` by ${s.reportedBy.name}` : ""} · ${formatDateTimeTz(s.reportedAt)}`
      : null,
    postCount: s._count.posts,
    program: s.program,
  });
  const shootRows = shoots.map(toShootRow);
  const awaitingShoots = shootRows.filter((s) => s.state === "awaiting-report");
  const upcomingShoots = shootRows.filter((s) => s.state === "upcoming");
  const reportedShoots = shootRows
    .filter((s) => s.state === "reported")
    .reverse();

  // The post form links to shoots worth posting from: anything still live,
  // and what was reported recently — that's where finished cuts come from.
  const shootOptions: ShootOption[] = shoots
    .filter((s) => canPostFrom(s, now))
    .reverse()
    .map((s) => ({
      id: s.id,
      label: `${s.title} · ${relativeDayLabel(tashkentYmd(s.shootAt), todayYmd)}${
        s.reportedAt ? " · reported" : ""
      }`,
    }));

  // ----- Posts -----
  const toPostRow = (p: (typeof posts)[number]): PostRow => ({
    id: p.id,
    title: p.title,
    dateYmd: tashkentYmd(p.publishAt),
    timeHm: tashkentHm(p.publishAt),
    timeLabel: formatTimeTz(p.publishAt),
    dayLabel: relativeDayLabel(tashkentYmd(p.publishAt), todayYmd),
    state: postState(p, now),
    platforms: p.platforms.filter(isPostPlatform),
    caption: p.caption,
    postUrl: p.postUrl,
    shoot: p.shoot,
    publishedLabel: p.publishedAt
      ? `Marked published ${formatDateTimeTz(p.publishedAt)}`
      : null,
    program: p.program,
  });
  const postRows = posts.map(toPostRow);
  const overduePosts = postRows.filter((p) => p.state === "overdue");
  const scheduledPosts = postRows.filter((p) => p.state === "scheduled");
  const publishedPosts = postRows.filter((p) => p.state === "out").reverse();

  // ----- Tasks -----
  const toTaskRow = (t: (typeof tasks)[number]): TaskRow => {
    const dueYmd = t.dueOn ? toYmd(t.dueOn) : null;
    const done = t.completedAt != null;
    const mine = t.assignee.id === userId;
    const setByMe = t.createdById === userId;
    return {
      id: t.id,
      title: t.title,
      note: t.note,
      dueYmd,
      dueLabel: dueYmd ? inSentence(relativeDayLabel(dueYmd, todayYmd)) : null,
      due: taskDue(dueYmd, done, todayYmd),
      percent: t.percent,
      done,
      completedLabel: t.completedAt
        ? `done ${inSentence(relativeDayLabel(tashkentYmd(t.completedAt), todayYmd))}`
        : null,
      createdById: t.createdById,
      setterName: t.createdBy?.name ?? "Someone",
      assignee: toMember(t.assignee),
      canMove: access.manager || mine || setByMe,
      canEdit: access.manager || setByMe,
      program: t.program,
    };
  };
  const taskRows = tasks.map(toTaskRow);
  const openTasks = taskRows.filter((t) => !t.done);
  const doneTasks = taskRows
    .map((t, i) => ({ t, at: tasks[i].completedAt?.getTime() ?? 0 }))
    .filter((x) => x.t.done)
    .sort((a, b) => b.at - a.at)
    .map((x) => x.t);

  // ----- Overview -----
  const shootsThisWeek = upcomingShoots.filter((s) => s.dateYmd <= weekEndYmd);
  const nextShoot = upcomingShoots[0];
  const postsThisWeek = scheduledPosts.filter((p) => p.dateYmd <= weekEndYmd);
  const myOpen = access.member
    ? openTasks.filter((t) => t.assignee.id === userId)
    : openTasks;
  const myOverdue = myOpen.filter((t) => t.due === "overdue").length;
  const myToday = myOpen.filter((t) => t.due === "today").length;

  return {
    todayYmd,
    memberViews,
    shootRows,
    awaitingShoots,
    upcomingShoots,
    reportedShoots,
    shootOptions,
    postRows,
    overduePosts,
    scheduledPosts,
    publishedPosts,
    taskRows,
    openTasks,
    doneTasks,
    shootsThisWeek,
    nextShoot,
    postsThisWeek,
    myOpen,
    myOverdue,
    myToday,
  };
}
