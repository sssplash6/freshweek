import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/auth";
import { assertApproved } from "@/lib/approval";
import { formatDateTimeTz } from "@/lib/dates";
import { formatDuration } from "@/lib/meetingNotes";
import { loadMeeting } from "@/lib/meetingViews";
import { BackLink } from "@/app/_components/BackLink";
import { AttendeesPanel } from "../_components/AttendeesPanel";
import { PdfNotes } from "../_components/PdfNotes";
import { ProcessingState } from "../_components/ProcessingState";
import { Recorder } from "../_components/Recorder";
import { ReportView } from "../_components/ReportView";
import { TodoList } from "../_components/TodoList";

export const metadata: Metadata = { title: "Meeting" };

/**
 * One meeting, whatever stage it's at: the recorder while it's being
 * recorded, progress while the notes are written, then the notes with their
 * to-dos and the transcript. Whoever recorded it runs it; everyone on its
 * attendee list reads and edits the notes and to-dos once they're written;
 * nobody else, admins included, gets in.
 */
export default async function MeetingPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await auth();
  if (!session?.user?.id) redirect("/signin");
  await assertApproved(session.user);

  const { id } = await params;
  const meeting = await loadMeeting(session.user, id);
  if (!meeting) notFound();
  const {
    m,
    isOwner,
    title,
    report,
    people,
    assignable,
    userIds,
    emails,
    transcript,
    todos,
    uploaded,
    stale,
    unreadable,
    nextSeq,
  } = meeting;

  return (
    <div className="mx-auto w-full max-w-3xl flex-1 px-4 py-8">
      <header className="mb-6 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-ink">{title}</h1>
          <p className="mt-1 text-sm text-muted-fg">
            {[
              formatDateTimeTz(m.createdAt),
              m.durationMs > 0 ? formatDuration(m.durationMs) : null,
              m.createdBy?.name
                ? `${uploaded ? "uploaded" : "recorded"} by ${m.createdBy.name}`
                : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        <BackLink href="/meetings" label="Meetings" />
      </header>

      <div className="mb-6">
        <AttendeesPanel
          meetingId={id}
          people={people}
          userIds={userIds}
          emails={emails}
          canEdit={isOwner}
        />
      </div>

      {m.status === "RECORDING" && isOwner && (
        <Recorder meetingId={id} nextSeq={nextSeq} savedMs={m.durationMs} />
      )}

      {(m.status === "PROCESSING" || m.status === "FAILED") && (
        <ProcessingState
          meetingId={id}
          failed={m.status === "FAILED"}
          error={m.error}
          stale={stale}
          canRetry={isOwner}
        />
      )}

      {m.status === "READY" && unreadable > 0 && (
        <p className="mb-6 rounded-lg bg-accent-soft px-3 py-2 text-sm text-accent-ink">
          {unreadable === 1
            ? "One part of the recording (a few minutes) couldn't be read, so it's missing from these notes."
            : `${unreadable} parts of the recording (a few minutes each) couldn't be read, so they're missing from these notes.`}
        </p>
      )}

      {m.status === "READY" && m.file && !report && (
        <div className="space-y-8">
          <PdfNotes
            meetingId={id}
            title={title}
            version={m.file.createdAt.toISOString()}
            canManage={isOwner}
            sentAtLabel={m.sentAt ? formatDateTimeTz(m.sentAt) : null}
            recipients={m.attendees.length}
          />
          <TodoList
            key={`todos-${m.updatedAt.toISOString()}`}
            meetingId={id}
            todos={todos}
            people={people}
            assignable={assignable}
            canEdit
          />
        </div>
      )}

      {m.status === "READY" && report && (
        <div className="space-y-8">
          <ReportView
            key={m.updatedAt.toISOString()}
            meetingId={id}
            title={title}
            report={report}
            version={m.updatedAt.toISOString()}
            canEdit
            canManage={isOwner}
            sentAtLabel={m.sentAt ? formatDateTimeTz(m.sentAt) : null}
            recipients={m.attendees.length}
          />
          <TodoList
            key={`todos-${m.updatedAt.toISOString()}`}
            meetingId={id}
            todos={todos}
            people={people}
            assignable={assignable}
            canEdit
          />
        </div>
      )}

      {transcript && m.status !== "RECORDING" && (
        <details className="mt-8 rounded-xl border border-line bg-surface">
          <summary className="cursor-pointer select-none px-4 py-3 text-sm font-semibold text-ink">
            {uploaded ? "Uploaded notes" : "Transcript"}
            <span className="ml-2 text-xs font-normal text-muted-fg">
              {uploaded ? "as uploaded" : "as spoken, machine-made"}
              {!uploaded &&
                /^Speaker \d+:/m.test(transcript) &&
                "; speaker numbers restart every few minutes"}
            </span>
          </summary>
          <p className="whitespace-pre-wrap border-t border-line px-4 py-3 text-sm leading-relaxed text-ink">
            {transcript}
          </p>
        </details>
      )}
    </div>
  );
}
