import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { BackLink } from "@/app/_components/BackLink";
import { assertApproved } from "@/lib/approval";
import { contentPlanAccess, inSentence, loadContentPlan } from "@/lib/contentPlan";
import { reconcileShootReminders } from "@/lib/shootReminders";
import { CalendarPanel } from "./_components/CalendarPanel";
import { ShootsPanel } from "./_components/ShootsPanel";
import { PostsPanel } from "./_components/PostsPanel";
import { TasksPanel } from "./_components/TasksPanel";

export const metadata: Metadata = { title: "Content plan" };

/**
 * The marketing department's content plan: the production calendar (what gets
 * shot, when, where, by whom), the posting calendar (what goes out when, and
 * where), and the tasks teammates hand each other. Department membership is
 * the access — every page gates on its own line, before any query.
 */
export default async function MarketingPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/signin");
  await assertApproved(session.user);
  const access = await contentPlanAccess(session.user);
  if (!access) redirect("/dashboard");
  // Other departments' leads: look, don't touch (see lib/marketingAccess.ts).
  const viewOnly = !access.member && !access.manager;

  // Upcoming-shoot reminders ride page loads — the lazy no-cron pattern the
  // dashboard already runs for fines and the payroll nudge. Best-effort.
  await reconcileShootReminders().catch(() => {});

  const userId = session.user.id;
  const {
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
  } = await loadContentPlan(userId, access);

  const tiles: {
    href: string;
    label: string;
    value: number;
    tone: "plain" | "warn" | "bad";
    sub: string;
  }[] = [
    {
      href: "#shoots",
      label: "Shoots · next 7 days",
      value: shootsThisWeek.length,
      tone: "plain",
      sub: nextShoot
        ? `Next: ${inSentence(nextShoot.dayLabel)}, ${nextShoot.timeLabel}`
        : "Nothing planned",
    },
    {
      href: "#shoots",
      label: "Waiting for Drive links",
      value: awaitingShoots.length,
      tone: awaitingShoots.length > 0 ? "warn" : "plain",
      sub: awaitingShoots.length > 0 ? "Filmed, report not filed" : "All reports filed",
    },
    {
      href: "#posts",
      label: "Posts · next 7 days",
      value: postsThisWeek.length,
      tone: overduePosts.length > 0 ? "bad" : "plain",
      sub:
        overduePosts.length > 0
          ? `${overduePosts.length} past time, not marked published`
          : "Nothing overdue",
    },
    {
      href: "#tasks",
      label: access.member ? "Tasks for you" : "Open tasks",
      value: myOpen.length,
      tone: myOverdue > 0 ? "bad" : myToday > 0 ? "warn" : "plain",
      sub:
        myOverdue > 0
          ? `${myOverdue} overdue`
          : myToday > 0
            ? `${myToday} due today`
            : "Nothing overdue",
    },
  ];
  const toneText = { plain: "text-ink", warn: "text-chart-warn", bad: "text-chart-bad" };

  return (
    <div
      data-readonly={viewOnly ? "" : undefined}
      className="mx-auto w-full max-w-6xl flex-1 px-4 py-8"
    >
      <header className="mb-6 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="text-xs font-semibold uppercase tracking-widest text-brand">
            Marketing
          </div>
          <h1 className="mt-1 text-2xl font-bold text-ink">Content plan</h1>
          <p className="mt-1 text-sm text-muted-fg">
            {viewOnly
              ? "View only: the marketing team runs this plan."
              : "Plan shoots, schedule posts and hand each other work."}{" "}
            All times are Tashkent time (GMT+5).
          </p>
        </div>
        <BackLink href="/dashboard" label="Dashboard" />
      </header>

      {memberViews.length === 0 && (
        <div className="mb-6 rounded-xl border border-chart-warn/50 bg-surface px-4 py-3 text-sm text-ink">
          Nobody is in the Marketing department yet, so there’s no one to assign
          shoots or tasks to.{" "}
          {access.manager && (
            <Link href="/departments" className="font-medium text-brand hover:underline">
              Add people on Departments
            </Link>
          )}
        </div>
      )}

      <nav
        aria-label="Content plan at a glance"
        className="mb-8 grid grid-cols-2 gap-3 sm:grid-cols-4"
      >
        {tiles.map((t) => (
          <a
            key={t.label}
            href={t.href}
            className="group rounded-xl border border-line bg-surface px-4 py-3 transition hover:border-brand/40 hover:bg-canvas"
          >
            <span className="block text-[11px] font-semibold uppercase tracking-wide text-muted-fg">
              {t.label}
            </span>
            <span className={`mt-1 block text-2xl font-bold tabular-nums ${toneText[t.tone]}`}>
              {t.value}
            </span>
            <span
              className={`mt-0.5 block truncate text-xs ${
                t.tone === "plain" ? "text-muted-fg" : toneText[t.tone]
              }`}
            >
              {t.sub}
            </span>
          </a>
        ))}
      </nav>

      <div className="mb-10">
        <CalendarPanel
          shoots={shootRows}
          posts={postRows}
          tasks={taskRows}
          todayYmd={todayYmd}
          members={memberViews}
          shootOptions={shootOptions}
        />
      </div>

      <div className="grid items-start gap-10 lg:grid-cols-2 lg:gap-8">
        <ShootsPanel
          awaiting={awaitingShoots}
          upcoming={upcomingShoots}
          reported={reportedShoots}
          members={memberViews}
          todayYmd={todayYmd}
        />
        <PostsPanel
          overdue={overduePosts}
          scheduled={scheduledPosts}
          published={publishedPosts}
          shootOptions={shootOptions}
          todayYmd={todayYmd}
        />
      </div>

      <div className="mt-10">
        <TasksPanel
          open={openTasks}
          done={doneTasks}
          members={memberViews}
          currentUserId={userId}
          canBeAssigned={access.member}
        />
      </div>
    </div>
  );
}
