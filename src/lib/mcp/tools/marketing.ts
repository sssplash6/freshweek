import * as z from "zod";

import type { PostRow } from "@/app/marketing/_components/PostsPanel";
import type { ShootRow } from "@/app/marketing/_components/ShootsPanel";
import type { TaskRow } from "@/app/marketing/_components/TasksPanel";
import { contentPlanAccess, loadContentPlan } from "@/lib/contentPlan";
import { POST_PLATFORM_LABEL, PROGRAMS } from "@/lib/marketing";
import {
  data,
  day,
  defineTool,
  pageOf,
  paging,
  refused,
  siteUrl,
  TURNED_AWAY,
  type AnyTool,
} from "@/lib/mcp/define";
import { postTools } from "@/lib/mcp/tools/marketing/posts";
import { shootTools } from "@/lib/mcp/tools/marketing/shoots";
import { taskTools } from "@/lib/mcp/tools/marketing/tasks";
import { reconcileShootReminders } from "@/lib/shootReminders";

/** The content plan: shoots, posts and the marketing team's tasks. */

type Plan = Awaited<ReturnType<typeof loadContentPlan>>;
type Listed = "shoots" | "posts" | "tasks";
type State = "open" | "finished" | "all";

const person = (one: { id: string; name: string } | null) =>
  one && { id: one.id, name: one.name };

/** A brief has no limit on the website, and one endless one would keep a whole list from being sent. */
const BRIEF_CHARS = 10_000;

const shootView = (s: ShootRow, forPosts: Set<string>) => ({
  id: s.id,
  title: s.title,
  day: s.dateYmd,
  time: s.timeHm,
  location: s.location,
  state: s.state.replace("-", "_"),
  assignee: person(s.assignee),
  program: s.program,
  brief: s.note?.slice(0, BRIEF_CHARS) ?? null,
  ...(s.note && s.note.length > BRIEF_CHARS && { brief_is_cut: true }),
  finished_url: s.finishedUrl,
  raw_url: s.rawUrl,
  report: s.reportedLabel,
  posts_planned: s.postCount,
  offered_for_posts: forPosts.has(s.id),
});

const postView = (p: PostRow) => ({
  id: p.id,
  title: p.title,
  day: p.dateYmd,
  time: p.timeHm,
  state: p.state === "out" ? "published" : p.state,
  platforms: p.platforms,
  program: p.program,
  caption: p.caption,
  post_url: p.postUrl,
  published: p.publishedLabel,
  shoot: p.shoot && {
    id: p.shoot.id,
    title: p.shoot.title,
    finished_url: p.shoot.finishedUrl,
  },
});

const taskView = (t: TaskRow, worksHere: boolean) => ({
  id: t.id,
  title: t.title,
  note: t.note,
  due: t.dueYmd,
  overdue: t.due === "overdue",
  percent: t.percent,
  done: t.done,
  finished: t.completedLabel,
  assignee: person(t.assignee),
  set_by: t.setterName,
  program: t.program,
  you_can_edit: worksHere && t.canEdit,
  you_can_set_progress: worksHere && t.canMove,
});

/** The rows of one list, in the page's order, with what the filters look at. */
function rowsOf(plan: Plan, part: Listed, state: State, worksHere: boolean) {
  if (part === "shoots") {
    const rows = {
      open: [...plan.awaitingShoots, ...plan.upcomingShoots],
      finished: plan.reportedShoots,
      all: plan.shootRows,
    }[state];
    const forPosts = new Set(plan.shootOptions.map((s) => s.id));
    return rows.map((s) => ({
      id: s.id,
      day: s.dateYmd as string | null,
      program: s.program,
      words: `${s.title} ${s.location} ${s.assignee?.name ?? ""}`,
      view: () => shootView(s, forPosts) as object,
    }));
  }
  if (part === "posts") {
    const rows = {
      open: [...plan.overduePosts, ...plan.scheduledPosts],
      finished: plan.publishedPosts,
      all: plan.postRows,
    }[state];
    return rows.map((p) => ({
      id: p.id,
      day: p.dateYmd as string | null,
      program: p.program,
      words: `${p.title} ${p.caption ?? ""} ${p.platforms.map((one) => POST_PLATFORM_LABEL[one]).join(" ")}`,
      view: () => postView(p) as object,
    }));
  }
  const rows = {
    open: plan.openTasks,
    finished: plan.doneTasks,
    all: plan.taskRows,
  }[state];
  return rows.map((t) => ({
    id: t.id,
    day: t.dueYmd,
    program: t.program,
    words: `${t.title} ${t.assignee.name} ${t.setterName}`,
    view: () => taskView(t, worksHere) as object,
  }));
}

const getContentPlan = defineTool({
  name: "get_content_plan",
  title: "Read the content plan",
  description:
    "The marketing team's content plan. overview: counts for the next 7 days, what is late, and the team with their ids. shoots, posts, tasks: one list, with filters and pages. Days and times are Tashkent's. For Marketing and admins; leads of other departments may only look. Like opening the page, it sends whoever films a shoot in the next 24 hours their reminder, if it hasn't gone out.",
  group: "marketing",
  kind: "read",
  input: z
    .object({
      part: z
        .enum(["overview", "shoots", "posts", "tasks"])
        .default("overview")
        .describe("What to read. The filters below are for the lists only."),
      state: z
        .enum(["open", "finished", "all"])
        .default("open")
        .describe(
          "open: shoots without a report, posts not out, tasks not done, the late ones first. finished: the rest, latest first. all: both, by date.",
        ),
      whose: z
        .enum(["everyone", "mine", "set_by_me"])
        .default("everyone")
        .describe(
          "For tasks only: mine are the ones to be done by the person.",
        ),
      program: z
        .enum([...PROGRAMS, "none"])
        .optional()
        .describe("Only this program's. none: what has no program."),
      from: day("Only from this day on.").optional(),
      to: day("Only up to this day.").optional(),
      query: z
        .string()
        .trim()
        .max(200)
        .optional()
        .describe(
          "Words in a title, a place, a caption, a channel or somebody's name.",
        ),
      ...paging(50, 15),
    })
    .strict(),
  available: ({ facts }) => facts.seesContentPlan(),
  run: async ({ user }, { part, state, whose, ...filters }) => {
    const access = await contentPlanAccess(user);
    if (!access) return refused(TURNED_AWAY);
    const { program, from, to, query, limit, offset } = filters;
    if (part === "overview" && (program || from || to || query))
      return refused("Filters go with part shoots, posts or tasks.", "part");
    if (part !== "tasks" && whose !== "everyone")
      return refused("Only tasks are anybody's own.", "whose");

    // As the page does before it reads. A mail that fails must not cost the plan.
    await reconcileShootReminders().catch(() => {});
    const plan = await loadContentPlan(user.id, access);
    const worksHere = access.member || access.manager;

    if (part === "overview") {
      const next = plan.nextShoot;
      return data({
        today: plan.todayYmd,
        you: {
          in_marketing: access.member,
          can_change_the_plan: worksHere,
          can_change_everyones_tasks: access.manager,
        },
        team: plan.memberViews.map(person),
        shoots: {
          next_7_days: plan.shootsThisWeek.length,
          waiting_for_a_report: plan.awaitingShoots.length,
          next: next
            ? {
                id: next.id,
                title: next.title,
                day: next.dateYmd,
                time: next.timeHm,
              }
            : null,
        },
        posts: {
          next_7_days: plan.postsThisWeek.length,
          past_their_time_and_not_marked_published: plan.overduePosts.length,
        },
        [access.member ? "your_open_tasks" : "open_tasks"]: {
          total: plan.myOpen.length,
          overdue: plan.myOverdue,
          due_today: plan.myToday,
        },
        url: siteUrl("/marketing"),
      });
    }

    const mine = new Set(
      plan.taskRows
        .filter((t) =>
          whose === "mine"
            ? t.assignee.id === user.id
            : t.createdById === user.id,
        )
        .map((t) => t.id),
    );
    const needle = query?.toLowerCase();
    const { items, ...page } = pageOf(
      rowsOf(plan, part, state, worksHere).filter(
        (row) =>
          (whose === "everyone" || mine.has(row.id)) &&
          (!program || (row.program ?? "none") === program) &&
          // A task without a day is on no calendar.
          (!from || (row.day !== null && row.day >= from)) &&
          (!to || (row.day !== null && row.day <= to)) &&
          (!needle || row.words.toLowerCase().includes(needle)),
      ),
      { limit, offset },
    );
    return data({ [part]: items.map((row) => row.view()), ...page });
  },
});

export const marketing: AnyTool[] = [
  getContentPlan,
  ...shootTools,
  ...postTools,
  ...taskTools,
];
