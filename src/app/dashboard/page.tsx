import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { Suspense } from "react";

export const metadata: Metadata = { title: "Dashboard" };
import { auth } from "@/auth";
import { mcpEnabled } from "@/lib/mcp/config";
import { prisma } from "@/lib/prisma";
import { isProfileComplete } from "@/lib/profile";
import { assertApproved } from "@/lib/approval";
import { isAdmin } from "@/lib/admin";
import { manageableUserIds } from "@/lib/manage";
import { ensureAvatar } from "@/lib/assignAvatar";
import {
  getArchivedWeeks,
  getEditableArchivedWeek,
  getOrCreateCurrentWeek,
  getWeekBounds,
} from "@/lib/weeks";
import {
  getArchivedMonths,
  getOrCreateCurrentMonth,
  monthLabel,
  nextMonthBounds,
} from "@/lib/months";
import { weekPercent } from "@/lib/progress";
import {
  archivedPeriodView,
  displayName,
  filedAssignedTasks,
  goalSections,
  toGoalView,
} from "@/lib/goalViews";
import { closingOf } from "@/lib/closePeriod";
import {
  birthdaysOn,
  dailyReportPromptFor,
  marketingPromptFor,
  reconcileOnDashboard,
  signupsAtDoor,
  todaysReports,
} from "@/lib/dashboardData";
import { formatDateTimeTz, formatYmd, toStamp, toYmd } from "@/lib/dates";
import { submitsAtBottom } from "@/lib/submitPlacement";
import { submissionNeedingPaymentDetails } from "@/lib/payroll";
import { PaymentDetailsPrompt } from "@/app/payroll/_components/PaymentDetailsPrompt";
import { isDailyReporter, isDailyReportRecipient } from "@/lib/dailyReports";
import { tashkentTodayYmd } from "@/lib/dailyReportTypes";
import { resolveAvatar } from "@/lib/avatar";
import { MARKETING_DEPARTMENT } from "@/lib/marketing";
import { GoalCard } from "./_components/GoalCard";
import { AddGoalCard } from "./_components/AddGoalCard";
import { ProfileMenu } from "./_components/ProfileMenu";
import { WeekProgress } from "./_components/WeekProgress";
import { StartNewWeekButton } from "./_components/StartNewWeekButton";
import { StartNewMonthButton } from "./_components/StartNewMonthButton";
import { FeedbackButton } from "./_components/FeedbackButton";
import { WeekArchive } from "./_components/WeekArchive";
import { WeekSubmit } from "./_components/WeekSubmit";
import { PenaltyNotice } from "./_components/PenaltyNotice";
import { NotificationsBell } from "./_components/NotificationsBell";
import { SignupRequestsButton } from "./_components/SignupRequestsButton";
import { SubmitReminder } from "./_components/SubmitReminder";
import { BonusNotice } from "./_components/BonusNotice";
import { AssignedTasks } from "./_components/AssignedTasks";
import { AssignGoalButton } from "./_components/AssignGoalButton";
import { DailyReportPrompt } from "./_components/DailyReportPrompt";
import { MarketingPrompt } from "./_components/MarketingPrompt";
import { BirthdayPrompt } from "./_components/BirthdayPrompt";
import { BirthdayBoard } from "./_components/BirthdayBoard";
import { TodaysReports } from "./_components/TodaysReports";
import { AssignedByMe } from "./_components/AssignedByMe";
import { Notepad } from "./_components/Notepad";
import { hasNotepad } from "@/lib/notepad";
import { PeriodToggle } from "./_components/PeriodToggle";
import { HoursWidgetSlot } from "./_components/HoursWidgetSlot";
import { HOURS_CARD_COOKIE } from "@/lib/hoursLive";
import { freshlogConfigured } from "@/lib/freshlog/client";
import { PENALTY_LABEL } from "@/lib/penalties";

// Render by the UTC calendar date the bounds were stored at, so the week label
// doesn't drift by the viewer's timezone.
function formatRange(start: Date, end: Date): string {
  return `${formatYmd(toYmd(start))} – ${formatYmd(toYmd(end))}`;
}

/** A Date → "YYYY-MM-DD" using its local calendar day (matches week bounds). */
function toLocalYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string | string[] }>;
}) {
  const session = await auth();
  const userId = session!.user.id;
  // Non-company sign-ups wait in /pending until a lead or admin lets them in.
  await assertApproved(session!.user);

  // Which period the dashboard shows: weekly goals (default) or monthly ones.
  const view = (await searchParams).view === "month" ? "month" : "week";
  const isMonth = view === "month";

  // Require a completed profile before showing the dashboard.
  const profile = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      name: true,
      workPhone: true,
      telegramUsername: true,
      // departmentId + mini: the header's join-request button counts only
      // sign-ups at a door this viewer can actually open, and a mini
      // department's lead seat opens none (lib/signupAlerts.ts). `name` tells
      // a Marketing seat — the shoot-reminder sweep runs for those members.
      memberships: {
        select: {
          role: true,
          departmentId: true,
          department: { select: { mini: true, name: true } },
        },
      },
      birthday: true,
      avatar: true,
    },
  });
  if (!profile || !isProfileComplete(profile)) redirect("/onboarding");
  // Leads at least one department — the only people the weekly deadline nags.
  const viewerIsLead = profile.memberships.some((m) => m.role === "LEAD");

  const viewerIsAdmin = isAdmin(session!.user.email);
  const myDoorIds = profile.memberships
    .filter((m) => m.role === "LEAD" && !m.department.mini)
    .map((m) => m.departmentId);
  const atMyDoor = await signupsAtDoor(viewerIsAdmin, myDoorIds);

  // A Marketing member (or an admin) also has the content plan's nudges fired.
  const viewerInMarketing = profile.memberships.some(
    (m) => m.department.name.toLowerCase() === MARKETING_DEPARTMENT.toLowerCase(),
  );
  const viewerIsMarketing = viewerIsAdmin || viewerInMarketing;
  await reconcileOnDashboard(userId, { isMarketing: viewerIsMarketing });
  // The content-plan row: what on /marketing is waiting on this member.
  // Department members only — an admin outside it gets the profile-menu link.
  const marketingPrompt = viewerInMarketing
    ? await marketingPromptFor(userId).catch(() => null)
    : null;

  // Backfill a unique avatar for users created before avatars existed.
  const avatar =
    profile.avatar ?? (await ensureAvatar(userId, session!.user.email));

  // The updates zone shows everything from the last 48 hours.
  const updatesSince = new Date(Date.now() - 48 * 60 * 60 * 1000);

  const now = new Date();

  // Daily-report surfaces: reporters get their own way in (a status row under
  // the period toggle — the dashboard hides the site nav), admins get today's
  // reports at a glance in the sidebar.
  const reportDayYmd = tashkentTodayYmd(now);
  const dailyReporter = isDailyReporter(session!.user.email);
  const dailyReportPrompt = await dailyReportPromptFor(
    { id: userId, email: session!.user.email },
    now,
  );
  const reportRecipient = isDailyReportRecipient(session!.user.email);
  const todaysReportRows = reportRecipient ? await todaysReports(now) : [];

  const [
    period,
    members,
    archivedPeriods,
    editableArchivedWeek,
    penalties,
    bonuses,
    assignedTasks,
    assignedByMe,
    recentNotifications,
    olderUnreadNotifications,
    unreadCount,
  ] = await Promise.all([
      isMonth ? getOrCreateCurrentMonth(userId) : getOrCreateCurrentWeek(userId),
      // Delegation and assign pickers. A pending sign-up can't reach the
      // dashboard, so nothing sent to them would ever be seen: leave them out.
      prisma.user.findMany({
        where: { id: { not: userId }, approvedAt: { not: null } },
        select: { id: true, name: true, email: true },
        orderBy: [{ name: "asc" }, { email: "asc" }],
      }),
      isMonth ? getArchivedMonths(userId) : getArchivedWeeks(userId),
      // The most recent archived week, loaded with full goal/subtask/share
      // detail — it's the one past week the archive lets the user edit.
      isMonth ? Promise.resolve(null) : getEditableArchivedWeek(userId),
      prisma.penalty.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          type: true,
          amount: true,
          paidAmount: true,
          note: true,
          createdAt: true,
          paidAt: true,
          meeting: { select: { scheduledAt: true } },
        },
      }),
      prisma.bonus.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        select: { id: true, amount: true, note: true, createdAt: true },
      }),
      prisma.assignedTask.findMany({
        where: { userId },
        orderBy: [{ completedAt: "asc" }, { createdAt: "desc" }],
        select: {
          id: true,
          title: true,
          note: true,
          scope: true,
          deadline: true,
          completedAt: true,
        },
      }),
      // Goals this user has assigned to others — shown beneath their fines.
      prisma.assignedTask.findMany({
        where: { assignedById: userId },
        orderBy: [{ completedAt: "asc" }, { createdAt: "desc" }],
        select: {
          id: true,
          title: true,
          note: true,
          scope: true,
          deadline: true,
          completedAt: true,
          user: { select: { name: true, email: true, avatar: true } },
        },
      }),
      prisma.notification.findMany({
        where: { userId, createdAt: { gte: updatesSince } },
        orderBy: { createdAt: "desc" },
        take: 30,
        select: {
          id: true,
          type: true,
          message: true,
          createdAt: true,
          readAt: true,
        },
      }),
      // Unread notifications older than the 48-hour window — the badge counts
      // them, so the dropdown must surface them too (below the recent list).
      prisma.notification.findMany({
        where: { userId, readAt: null, createdAt: { lt: updatesSince } },
        orderBy: { createdAt: "desc" },
        take: 10,
        select: {
          id: true,
          type: true,
          message: true,
          createdAt: true,
          readAt: true,
        },
      }),
      // Unread notifications of any age — the bell badge counts these, so an
      // unread fine older than 48 hours doesn't silently drop off the badge.
      prisma.notification.count({ where: { userId, readAt: null } }),
    ]);

  // The user's own fines. Only what's *still owed* drives the money block —
  // a fine drops out once it's fully settled (cut from salary), and one that's
  // been part-paid counts for the remainder only, so the figure is always what
  // they'd actually pay today. Everything settled to date, whole fines and part
  // payments alike, is summed separately as a quiet "paid" note. This week's
  // outstanding fines are broken out front-and-centre, on both views.
  // A fine's "date" is the meeting it relates to (for skips) or when it was
  // recorded (late submissions / manual fines).
  const activePenalties = penalties.filter((p) => p.paidAt == null);
  const outstandingTotal = activePenalties.reduce(
    (s, p) => s + (p.amount - p.paidAmount),
    0,
  );
  const paidTotal = penalties.reduce((s, p) => s + p.paidAmount, 0);
  // "This week" for the fines breakdown: the viewed period's own bounds on the
  // week view; the current calendar week on the month view (fines aren't
  // month-scoped, so the week split must stay literal there).
  const weekWindow = isMonth
    ? getWeekBounds(now)
    : { start: period.startDate, end: period.endDate };
  const weekStartMs = weekWindow.start.getTime();
  const weekEndMs = weekWindow.end.getTime();
  const penaltyDate = (p: (typeof penalties)[number]) =>
    p.meeting?.scheduledAt ?? p.createdAt;
  const toRow = (p: (typeof penalties)[number]) => ({
    id: p.id,
    label: PENALTY_LABEL[p.type],
    // What's left on it, with the original amount alongside so a part payment
    // is visible rather than looking like the fine was quietly reduced.
    amount: p.amount - p.paidAmount,
    fullAmount: p.amount,
    paidAmount: p.paidAmount,
    note: p.note,
    dateLabel: formatDateTimeTz(penaltyDate(p)),
  });
  const inThisWeek = (p: (typeof penalties)[number]) => {
    const d = penaltyDate(p).getTime();
    return d >= weekStartMs && d <= weekEndMs;
  };
  const weekPenalties = activePenalties.filter(inThisWeek).map(toRow);
  // Earlier outstanding fines are itemised too (not just summed) so the reason
  // for every unpaid fine stays visible, not only this week's.
  const earlierPenalties = activePenalties
    .filter((p) => !inThisWeek(p))
    .map(toRow);
  const weekPenaltyTotal = weekPenalties.reduce((s, p) => s + p.amount, 0);

  // The user's own bonuses — tracked separately from fines (no netting), shown
  // alongside them so the person sees both. Not period-scoped.
  const bonusTotal = bonuses.reduce((s, b) => s + b.amount, 0);
  const bonusRows = bonuses.map((b) => ({
    id: b.id,
    amount: b.amount,
    note: b.note,
    dateLabel: formatDateTimeTz(b.createdAt),
  }));

  // Notifications from the last 48 hours, for the header bell.
  const updates = recentNotifications.map((n) => ({
    id: n.id,
    type: n.type,
    message: n.message,
    dateLabel: formatDateTimeTz(n.createdAt),
    unread: n.readAt == null,
  }));

  // Older unread ones — everything the badge counts is listed somewhere.
  const olderUnread = olderUnreadNotifications.map((n) => ({
    id: n.id,
    type: n.type,
    message: n.message,
    dateLabel: formatDateTimeTz(n.createdAt),
    unread: true,
  }));

  // Admin-assigned tasks — shown as a standalone list, not part of week %.
  // Weekly-scoped ones surface on the week view, monthly ones on the month view.
  const scopedAssigned = assignedTasks.filter(
    (t) => (t.scope === "MONTHLY") === isMonth,
  );

  // Ones finished in a period that is archived now are filed there.
  const filedAssigned = filedAssignedTasks(scopedAssigned, archivedPeriods);
  const filedAssignedIds = new Set(
    [...filedAssigned.values()].flat().map((t) => t.id),
  );

  const assignedTaskViews = scopedAssigned
    .filter((t) => !filedAssignedIds.has(t.id))
    .map((t) => ({
      id: t.id,
      title: t.title,
      note: t.note,
      deadlineLabel: t.deadline ? formatYmd(toYmd(t.deadline)) : null,
      done: t.completedAt != null,
    }));

  // Goals this user handed to others (both scopes), pending first.
  const assignedByMeViews = assignedByMe.map((t) => {
    const av = resolveAvatar(t.user.avatar, t.user.email ?? t.user.name);
    return {
      id: t.id,
      title: t.title,
      recipient: displayName(t.user),
      emoji: av.emoji,
      bg: av.bg,
      scope: t.scope,
      deadlineLabel: t.deadline ? formatYmd(toYmd(t.deadline)) : null,
      deadline: t.deadline ? toYmd(t.deadline) : null,
      note: t.note,
      done: t.completedAt != null,
    };
  });

  const overall = weekPercent(period.goals);
  const locked = period.goalsLocked;
  const submittedAtLabel = period.submittedAt
    ? formatDateTimeTz(period.submittedAt)
    : null;

  const {
    nextWeek,
    canStartNextWeek,
    incompleteGoals,
    carryGoals,
  } = closingOf(period, { isMonth, email: session!.user.email }, now);

  // The private notepad in the right column, for the accounts in
  // lib/notepad.ts only.
  const notepad = hasNotepad(session!.user.email)
    ? ((
        await prisma.notepad.findUnique({
          where: { userId },
          select: { body: true },
        })
      )?.body ?? "")
    : null;

  // Mentors paid by their Freshlog hours get a live card of this month's pay
  // (lib/hoursLive.ts). Department leads keep a typed salary, so it's never
  // theirs; for everyone else the card decides for itself, from Freshlog,
  // inside a Suspense boundary so Freshlog never slows this page down.
  const hoursWidget = freshlogConfigured() && !viewerIsLead;
  const hoursHidden =
    hoursWidget &&
    (await cookies()).get(HOURS_CARD_COOKIE)?.value === "hidden";

  // A pay request filed before the card/bank fields existed has nothing
  // finance can pay from, and nothing tells the filer. The dashboard is where
  // everyone lands, so the ask happens here as well as on /payroll.
  const needsPayoutDetails = await submissionNeedingPaymentDetails(userId);

  const birthdaysToday = (await birthdaysOn(reportDayYmd)).map((p) => ({
    ...p,
    isYou: p.id === userId,
  }));

  const todayYmd = toYmd(now);
  const nowStamp = toStamp(now);

  // Default date range for the next week (editable in the Start-new-week
  // dialog); the next month is fixed — always the following calendar month.
  const defaultWeekStart = toLocalYmd(nextWeek.start);
  const defaultWeekEnd = toLocalYmd(nextWeek.end);
  const nextMonthName = monthLabel(nextMonthBounds(period.endDate).start);

  // The Friday the window opens: three days before the new week's Monday.
  const opensOnLabel = formatYmd(
    toLocalYmd(new Date(nextWeek.start.getTime() - 3 * 86_400_000)),
  );

  const goals = period.goals.map(toGoalView);

  // The editable archived week's goals, in position order (no completed-first
  // re-sort — reordering while editing would be jarring).
  const editableArchiveGoals =
    editableArchivedWeek?.goals.map(toGoalView) ?? null;

  const { inboxGoals, sharedGoals, myGoals } = goalSections(goals);

  const team = members.map((m) => ({ id: m.id, name: displayName(m) }));

  // Who the viewer may assign goals to: everyone for admins, the members under
  // their departments for leads, nobody otherwise (the FAB hides itself).
  const manageScope = await manageableUserIds({
    id: userId,
    email: session!.user.email,
  });
  const assignablePeople =
    manageScope === "all" ? team : team.filter((m) => manageScope.has(m.id));

  const archive = archivedPeriods.map((p) => ({
    ...archivedPeriodView(p),
    label: isMonth ? monthLabel(p.startDate) : formatRange(p.startDate, p.endDate),
    // Assigned tasks finished in this period, filed here rather than the Inbox.
    assignedTasks: (filedAssigned.get(p.id) ?? []).map((t) => ({
      id: t.id,
      title: t.title,
      deadlineLabel: t.deadline ? formatYmd(toYmd(t.deadline)) : null,
    })),
  }));

  // The user's own money block — fines and bonuses, shown on both views (a
  // fine isn't week-scoped, so it can't vanish on the month view). Lives in
  // the left sidebar on desktop; on smaller screens (no sidebar) it renders at
  // the top of the main column instead.
  const moneyNotices =
    outstandingTotal > 0 || bonusTotal > 0 ? (
      <>
        {outstandingTotal > 0 && (
          <PenaltyNotice
            weekPenalties={weekPenalties}
            earlierPenalties={earlierPenalties}
            weekTotal={weekPenaltyTotal}
            outstandingTotal={outstandingTotal}
            paidTotal={paidTotal}
          />
        )}
        {bonusTotal > 0 && <BonusNotice bonuses={bonusRows} total={bonusTotal} />}
      </>
    ) : null;

  // The submit control sits above the goal list for everyone except the
  // accounts in lib/submitPlacement.ts, who read down their goals first and
  // hit Submit at the end. Built once here so both spots stay in sync.
  const submitAtBottom = submitsAtBottom(session!.user.email);
  const weekSubmit = (
    <WeekSubmit
      scope={view}
      locked={locked}
      submittedAtLabel={submittedAtLabel}
      goalCount={goals.length}
      placement={submitAtBottom ? "bottom" : "top"}
    />
  );

  return (
    <>
      {/* Entry alert: nags until this period's goals are submitted once.
          Submissions are only expected from department leads — members can
          still submit, they're just never nagged about it. */}
      {period.submittedAt == null && viewerIsLead && (
        <SubmitReminder scope={view} />
      )}

      <div className="mx-auto flex w-full max-w-6xl flex-1 gap-6 px-4 py-8">
      <aside className="hidden w-64 shrink-0 lg:block">
        <div className="sticky top-8">
          {todaysReportRows.length > 0 && (
            <div className="mb-6">
              <TodaysReports rows={todaysReportRows} />
            </div>
          )}
          {hoursWidget && (
            <Suspense fallback={null}>
              <HoursWidgetSlot userId={userId} hidden={hoursHidden} className="mb-6" />
            </Suspense>
          )}
          {moneyNotices && (
            <div className="mb-6 flex flex-col gap-3">{moneyNotices}</div>
          )}
          <WeekArchive
            weeks={archive}
            periodNoun={view}
            editableWeek={
              editableArchivedWeek && editableArchiveGoals
                ? { id: editableArchivedWeek.id, goals: editableArchiveGoals }
                : null
            }
            team={team}
            todayYmd={todayYmd}
            nowStamp={nowStamp}
          />
        </div>
      </aside>

      <main className="flex w-full min-w-0 max-w-3xl flex-1 flex-col">
        <header className="mb-6 flex items-start justify-between gap-3 sm:gap-4">
        <div className="min-w-0">
          <div className="text-xs font-semibold uppercase tracking-widest text-brand">
            freshman.academy
          </div>
          <h1 className="mt-1 text-xl font-bold text-ink sm:text-2xl">
            {isMonth
              ? monthLabel(period.startDate)
              : formatRange(period.startDate, period.endDate)}
          </h1>
        </div>
        <div className="flex shrink-0 items-center gap-2 sm:gap-4">
          {(viewerIsLead || viewerIsAdmin) && (
            <Link
              href={viewerIsLead ? "/department" : "/departments"}
              className="hidden items-center whitespace-nowrap rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-brand transition hover:bg-canvas hover:ring-2 hover:ring-brand-soft sm:inline-flex"
            >
              {viewerIsLead ? "My Department" : "Departments"}
            </Link>
          )}
          <WeekProgress percent={overall} label={isMonth ? "Month" : "Week"} />
          <div className="flex items-center gap-2">
            <SignupRequestsButton
              count={atMyDoor.count}
              summary={atMyDoor.summary}
              href={viewerIsAdmin ? "/admin" : "/department"}
            />
            <NotificationsBell
              updates={updates}
              olderUnread={olderUnread}
              unreadCount={unreadCount}
            />
            <ProfileMenu
              name={session!.user.name}
              email={session!.user.email}
              avatar={avatar}
              isAdmin={isAdmin(session!.user.email)}
              isLead={viewerIsLead}
              isMarketing={viewerIsMarketing || viewerIsLead}
              canConnect={mcpEnabled()}
            />
          </div>
        </div>
      </header>

      {needsPayoutDetails && (
        <PaymentDetailsPrompt
          pending={{
            submissionId: needsPayoutDetails.id,
            method: needsPayoutDetails.method,
            details: needsPayoutDetails.details,
            periodLabel: needsPayoutDetails.periodLabel,
          }}
        />
      )}

      {/* The one ask that used to be a locked door: a missing birthday sent
          people to /onboarding instead of the dashboard, so the accounts that
          predate the field could never be told what was wanted. They're let
          in now and nagged here. */}
      {profile.birthday == null && <BirthdayPrompt maxYmd={todayYmd} />}

      <PeriodToggle view={view} showDaily={dailyReporter || reportRecipient} />

      {dailyReportPrompt && (
        <div className="mb-5">
          <DailyReportPrompt {...dailyReportPrompt} />
        </div>
      )}

      {marketingPrompt && (
        <div className="mb-5">
          <MarketingPrompt {...marketingPrompt} />
        </div>
      )}

      {todaysReportRows.length > 0 && (
        <div className="mb-5 lg:hidden">
          <TodaysReports rows={todaysReportRows} />
        </div>
      )}

      {hoursWidget && (
        <Suspense fallback={null}>
          <HoursWidgetSlot userId={userId} hidden={hoursHidden} className="mb-5 lg:hidden" />
        </Suspense>
      )}

      {moneyNotices && (
        <div
          className={`mb-5 grid items-start gap-3 lg:hidden ${
            outstandingTotal > 0 && bonusTotal > 0 ? "sm:grid-cols-2" : ""
          }`}
        >
          {moneyNotices}
        </div>
      )}

      {/* xl:hidden, not lg — the card lives in the right sidebar now, which
          only exists from xl up; between lg and xl it must stay inline. */}
      {assignedByMeViews.length > 0 && (
        <div className="mb-5 xl:hidden">
          <AssignedByMe items={assignedByMeViews} />
        </div>
      )}

      {notepad != null && (
        <div className="mb-5 xl:hidden">
          <Notepad initial={notepad} />
        </div>
      )}

      {assignedTaskViews.length > 0 && (
        <section className="mb-6">
          <div className="mb-3 flex items-center gap-2">
            <h2 className="text-sm font-semibold text-ink">
              Assigned by leadership
            </h2>
            <span className="rounded-full bg-canvas px-2 py-0.5 text-[11px] font-bold tabular-nums text-muted-fg">
              {assignedTaskViews.length}
            </span>
          </div>
          <AssignedTasks tasks={assignedTaskViews} />
        </section>
      )}

      {inboxGoals.length > 0 && (
        <section className="mb-6">
          <div className="mb-3 flex items-center gap-2">
            <h2 className="text-sm font-semibold text-ink">
              Assigned by colleagues
            </h2>
            <span className="rounded-full bg-canvas px-2 py-0.5 text-[11px] font-bold tabular-nums text-muted-fg">
              {inboxGoals.length}
            </span>
          </div>
          <div className="flex flex-col gap-4">
            {inboxGoals.map((goal, i) => (
              <GoalCard
                key={goal.id}
                goal={goal}
                index={i + 1}
                team={team}
                todayYmd={todayYmd}
                nowStamp={nowStamp}
                locked={locked}
              />
            ))}
          </div>
        </section>
      )}

      {!submitAtBottom && weekSubmit}

      <section className="flex flex-col gap-4">
        {myGoals.map((goal, i) => (
          <GoalCard
            key={goal.id}
            goal={goal}
            index={i + 1}
            team={team}
            todayYmd={todayYmd}
            nowStamp={nowStamp}
            locked={locked}
          />
        ))}

        {!locked && (
          <AddGoalCard
            nextIndex={myGoals.length + 1}
            todayYmd={todayYmd}
            scope={view}
          />
        )}

        {myGoals.length === 0 && (
          <p className="px-1 text-sm text-muted-fg">
            Add your goals for the {view}, then break each one into subtasks.
          </p>
        )}
      </section>

      {submitAtBottom && weekSubmit}

      {sharedGoals.length > 0 && (
        <section className="mt-8">
          <div className="mb-3 flex items-center gap-2">
            <h2 className="text-sm font-semibold text-ink">Shared goals</h2>
            <span className="rounded-full bg-canvas px-2 py-0.5 text-[11px] font-bold tabular-nums text-muted-fg">
              {sharedGoals.length}
            </span>
            <span className="text-xs text-muted-fg">
              with subtasks from your team
            </span>
          </div>
          <div className="flex flex-col gap-4">
            {sharedGoals.map((goal, i) => (
              <GoalCard
                key={goal.id}
                goal={goal}
                index={i + 1}
                team={team}
                todayYmd={todayYmd}
                nowStamp={nowStamp}
                locked={locked}
              />
            ))}
          </div>
        </section>
      )}

      {/* Both sidebars are hidden on narrow screens (archive below lg, the
          birthday board below xl); surface their content inline so nothing is
          lost on mobile. */}
      <div className="mt-8 lg:hidden">
        <WeekArchive
          weeks={archive}
          periodNoun={view}
          editableWeek={
            editableArchivedWeek && editableArchiveGoals
              ? { id: editableArchivedWeek.id, goals: editableArchiveGoals }
              : null
          }
          team={team}
          todayYmd={todayYmd}
          nowStamp={nowStamp}
        />
      </div>
      {birthdaysToday.length > 0 && (
        <div className="mt-8 xl:hidden">
          <BirthdayBoard people={birthdaysToday} />
        </div>
      )}

        <footer className="mt-10 border-t border-line pt-6">
          {isMonth ? (
            <StartNewMonthButton
              incompleteGoals={incompleteGoals}
              nextMonthLabel={nextMonthName}
              todayYmd={todayYmd}
            />
          ) : (
            <StartNewWeekButton
              incompleteGoals={incompleteGoals}
              carryGoals={carryGoals}
              defaultStart={defaultWeekStart}
              defaultEnd={defaultWeekEnd}
              canStart={canStartNextWeek}
              opensOnLabel={opensOnLabel}
            />
          )}
        </footer>
      </main>

      {/* Mounted only when it has something to hold: an empty 16rem column
          would sit there pulling the centred main content off to the left. */}
      {(assignedByMeViews.length > 0 ||
        birthdaysToday.length > 0 ||
        notepad != null) && (
        <aside className="hidden w-64 shrink-0 xl:block">
          <div className="sticky top-8 flex flex-col gap-6">
            {notepad != null && <Notepad initial={notepad} />}
            {assignedByMeViews.length > 0 && (
              <AssignedByMe items={assignedByMeViews} />
            )}
            {birthdaysToday.length > 0 && (
              <BirthdayBoard people={birthdaysToday} />
            )}
          </div>
        </aside>
      )}

      {/* Admins can assign to anyone; a department lead to the members under
          them (the action re-checks the same scope server-side). */}
      {assignablePeople.length > 0 && (
        <AssignGoalButton people={assignablePeople} />
      )}
      <FeedbackButton />
      </div>
    </>
  );
}
