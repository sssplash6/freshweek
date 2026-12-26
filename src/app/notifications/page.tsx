import type { Metadata } from "next";
import { redirect } from "next/navigation";

export const metadata: Metadata = { title: "Notifications" };
import { auth } from "@/auth";
import { assertApproved } from "@/lib/approval";
import { prisma } from "@/lib/prisma";
import { formatDateTimeTz } from "@/lib/dates";
import { NOTIFICATION_DOT } from "@/lib/notificationTypes";
import { BackLink } from "@/app/_components/BackLink";
import { MarkAllReadButton } from "./_components/MarkAllReadButton";

/** How many notifications one page load carries. */
const NOTIFICATION_LIMIT = 200;

type Row = {
  id: string;
  dot: string;
  message: string;
  dateLabel: string;
  unread: boolean;
};

/**
 * The full notification history behind the header bell's "Expand" action —
 * everything the user has ever been notified about (fines, bonuses, assigned
 * tasks, reports), newest first, with the bell's 48-hour window broken out.
 */
export default async function NotificationsPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/signin");
  await assertApproved(session.user);

  // Fetch one past the limit purely to learn whether there are older ones —
  // the page claims to show everything, so if it can't, it has to say so.
  const page = await prisma.notification.findMany({
    where: { userId: session.user.id },
    orderBy: { createdAt: "desc" },
    take: NOTIFICATION_LIMIT + 1,
    select: {
      id: true,
      type: true,
      message: true,
      createdAt: true,
      readAt: true,
    },
  });
  const truncated = page.length > NOTIFICATION_LIMIT;
  const notifications = truncated ? page.slice(0, NOTIFICATION_LIMIT) : page;
  const hasUnread = notifications.some((n) => n.readAt == null);

  const cutoff = Date.now() - 48 * 60 * 60 * 1000;
  const toRow = (n: (typeof notifications)[number]): Row => ({
    id: n.id,
    dot: NOTIFICATION_DOT[n.type],
    message: n.message,
    dateLabel: formatDateTimeTz(n.createdAt),
    unread: n.readAt == null,
  });
  const recent = notifications
    .filter((n) => n.createdAt.getTime() >= cutoff)
    .map(toRow);
  const earlier = notifications
    .filter((n) => n.createdAt.getTime() < cutoff)
    .map(toRow);

  return (
    <div className="page-wrap">
      <header className="mb-4 flex items-start justify-between gap-4 max-sm:flex-col">
        <div>
          <h1 className="page-title">Notifications</h1>
          <p className="mt-1 text-sm text-muted-fg">
            {truncated
              ? `Your latest ${NOTIFICATION_LIMIT} updates — fines, bonuses, assigned tasks and reports.`
              : "Every update you\u2019ve received — fines, bonuses, assigned tasks and reports."}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {hasUnread && <MarkAllReadButton />}
          <BackLink href="/dashboard" label="Dashboard" />
        </div>
      </header>

      {notifications.length === 0 ? (
        <p className="text-sm text-muted-fg">
          Nothing yet — updates will appear here as they happen.
        </p>
      ) : (
        <>
          <Section title="Last 48 hours" rows={recent} emptyHint="Nothing new." />
          {earlier.length > 0 && (
            <Section title="Earlier" rows={earlier} emptyHint="" />
          )}
          {truncated && (
            <p className="mt-4 text-xs text-muted-fg">
              {`Older updates beyond the most recent ${NOTIFICATION_LIMIT} aren\u2019t shown.`}
            </p>
          )}
        </>
      )}
    </div>
  );
}

function Section({
  title,
  rows,
  emptyHint,
}: {
  title: string;
  rows: Row[];
  emptyHint: string;
}) {
  return (
    <section className="sec">
      <div className="sec-head">
        <h2>{title}</h2>
      </div>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-fg">{emptyHint}</p>
      ) : (
        <ul className="panel">
          {rows.map((r) => (
            <li
              key={r.id}
              className="flex items-baseline gap-3 border-t border-line py-2.5 text-sm first:border-t-0"
            >
              <span
                className={`h-2 w-2 shrink-0 translate-y-px rounded-full ${r.dot}`}
                aria-hidden="true"
              />
              <span
                className={`min-w-0 flex-1 break-words text-ink ${
                  r.unread ? "font-semibold" : ""
                }`}
              >
                {r.message}
              </span>
              <span className="shrink-0 text-xs text-muted-fg">
                {r.dateLabel}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
