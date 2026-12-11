import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { assertApproved } from "@/lib/approval";
import { prisma } from "@/lib/prisma";
import { formatDateTimeTz } from "@/lib/dates";
import { formatDuration, readReport } from "@/lib/meetingNotes";
import { visibleMeetingsWhere } from "@/lib/meetingNotesJobs";
import { openRouterConfigured } from "@/lib/openrouter";
import { BackLink } from "@/app/_components/BackLink";

export const metadata: Metadata = { title: "Meetings" };

// ponytail: newest 300 only; add paging once the archive outgrows it.
const LIMIT = 300;

const STATUS: Record<string, { label: string; className: string }> = {
  RECORDING: { label: "Recording", className: "bg-red-50 text-red-700" },
  PROCESSING: { label: "Writing notes", className: "bg-brand-soft text-brand" },
  FAILED: { label: "Needs a retry", className: "bg-red-50 text-red-700" },
  DRAFT: { label: "Not sent yet", className: "bg-accent-soft text-accent-ink" },
  SENT: { label: "Sent", className: "bg-canvas text-muted-fg" },
};

/**
 * The meeting archive, by presence: the meetings you recorded, and the ones
 * you attended once their notes were sent. Anyone can start a new one.
 */
export default async function MeetingsPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/signin");
  await assertApproved(session.user);
  const me = session.user.id;

  const meetings = await prisma.meetingNote.findMany({
    where: visibleMeetingsWhere(me),
    orderBy: { createdAt: "desc" },
    take: LIMIT,
    select: {
      id: true,
      title: true,
      createdById: true,
      status: true,
      report: true,
      durationMs: true,
      sentAt: true,
      createdAt: true,
      file: { select: { filename: true } },
      _count: { select: { attendees: true, todos: true } },
    },
  });

  return (
    <div className="mx-auto w-full max-w-3xl flex-1 px-4 py-8">
      <header className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-ink">Meetings</h1>
          <p className="mt-1 text-sm text-muted-fg">
            Record a meeting to get English notes with to-dos, or upload a PDF of its notes.
            You see the meetings you added and the ones you were in.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Link
            href="/meetings/new?upload"
            className="rounded-lg border border-line px-3.5 py-2 text-sm font-semibold text-ink transition hover:bg-canvas"
          >
            Upload notes
          </Link>
          <Link
            href="/meetings/new"
            className="rounded-lg bg-brand px-3.5 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark"
          >
            New meeting
          </Link>
          <BackLink href="/dashboard" label="Dashboard" />
        </div>
      </header>

      {!openRouterConfigured() && (
        <p className="mb-4 rounded-lg bg-accent-soft px-3 py-2 text-sm text-accent-ink">
          Transcription isn&apos;t set up on this server (OPENROUTER_API_KEY is missing), so
          recordings can&apos;t be turned into notes yet.
        </p>
      )}

      {meetings.length === 0 ? (
        <p className="px-1 text-sm text-muted-fg">
          No meetings yet. Press New meeting when the next one starts.
        </p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
          {meetings.map((m) => {
            const status =
              m.status === "READY" ? (m.sentAt ? STATUS.SENT : STATUS.DRAFT) : STATUS[m.status];
            const title =
              m.title ??
              readReport(m.report)?.title ??
              m.file?.filename.replace(/\.pdf$/i, "") ??
              "Untitled meeting";
            const meta = [
              formatDateTimeTz(m.createdAt),
              m.file ? "PDF" : null,
              m.durationMs > 0 ? formatDuration(m.durationMs) : null,
              m._count.attendees > 0
                ? `${m._count.attendees} ${m._count.attendees === 1 ? "attendee" : "attendees"}`
                : null,
              m._count.todos > 0
                ? `${m._count.todos} ${m._count.todos === 1 ? "to-do" : "to-dos"}`
                : null,
            ].filter(Boolean);
            return (
              <li key={m.id}>
                <Link
                  href={`/meetings/${m.id}`}
                  className="flex items-center gap-3 px-4 py-3 transition hover:bg-canvas"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-ink">{title}</p>
                    <p className="mt-0.5 text-xs text-muted-fg">{meta.join(" · ")}</p>
                  </div>
                  {m.createdById === me && (
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${status.className}`}
                    >
                      {status.label}
                    </span>
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
