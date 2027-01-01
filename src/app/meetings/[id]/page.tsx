import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/auth";
import { assertApproved } from "@/lib/approval";
import { prisma } from "@/lib/prisma";
import { formatDateTimeTz, formatYmd, toYmd } from "@/lib/dates";
import { WRITTEN_NOTES, formatDuration, isNoSpeech, readReport } from "@/lib/meetingNotes";
import { UNREADABLE, isStale, meetingAccess, meetingPeople } from "@/lib/meetingNotesJobs";
import { manageableUserIds } from "@/lib/manage";
import { BackLink } from "@/app/_components/BackLink";
import { AttendeesPanel } from "../_components/AttendeesPanel";
import { PdfNotes } from "../_components/PdfNotes";
import { ProcessingState } from "../_components/ProcessingState";
import { Recorder } from "../_components/Recorder";
import { ReportView } from "../_components/ReportView";
import { TodoList, type TodoView } from "../_components/TodoList";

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
  const access = await meetingAccess(session.user.id, id);
  if (!access) notFound();
  const isOwner = access === "owner";

  const m = await prisma.meetingNote.findUnique({
    where: { id },
    select: {
      title: true,
      status: true,
      error: true,
      durationMs: true,
      report: true,
      sentAt: true,
      createdAt: true,
      updatedAt: true,
      createdBy: { select: { name: true } },
      attendees: {
        orderBy: { createdAt: "asc" },
        select: { userId: true, email: true },
      },
      file: { select: { filename: true, createdAt: true } },
      pieces: {
        orderBy: { seq: "asc" },
        select: { seq: true, mimeType: true, transcript: true, error: true },
      },
      todos: {
        orderBy: { position: "asc" },
        select: {
          id: true,
          title: true,
          ownerName: true,
          suggestedUserId: true,
          due: true,
          assignedTask: { select: { deadline: true, user: { select: { name: true } } } },
        },
      },
    },
  });
  if (!m) notFound();

  const people = await meetingPeople();
  // Who this viewer may delegate a to-do to: the same rule as Assign on the
  // dashboard (admins anyone, a lead their members, everyone else nobody).
  const scope = await manageableUserIds({ id: session.user.id, email: session.user.email });
  const assignable = scope === "all" ? people : people.filter((p) => scope.has(p.id));
  const report = readReport(m.report);
  const title =
    m.title ?? report?.title ?? m.file?.filename.replace(/\.pdf$/i, "") ?? "Untitled meeting";
  const userIds = m.attendees.flatMap((a) => (a.userId ? [a.userId] : []));
  const emails = m.attendees.flatMap((a) => (a.email ? [a.email] : []));
  // Attendees picked before someone left the team still show by name.
  const known = new Set(people.map((p) => p.id));
  const missing = userIds.filter((u) => !known.has(u));
  if (missing.length > 0) {
    const gone = await prisma.user.findMany({
      where: { id: { in: missing } },
      select: { id: true, name: true, email: true },
    });
    people.push(...gone.map((g) => ({ id: g.id, name: g.name ?? g.email ?? "Unknown", email: g.email })));
  }

  const transcript = m.pieces
    .map((p) => p.transcript?.trim() ?? "")
    .filter(Boolean)
    .join("\n\n");
  const todos: TodoView[] = m.todos.map((t) => ({
    id: t.id,
    title: t.title,
    ownerName: t.ownerName,
    suggestedUserId: t.suggestedUserId,
    due: t.due ? toYmd(t.due) : null,
    delegated: t.assignedTask
      ? {
          name: t.assignedTask.user.name ?? "someone",
          dueLabel: t.assignedTask.deadline ? formatYmd(toYmd(t.assignedTask.deadline)) : null,
        }
      : null,
  }));
  const uploaded = m.file != null || m.pieces.some((p) => p.mimeType === WRITTEN_NOTES);
  const stale = isStale(m.status, m.updatedAt);
  const unreadable = m.pieces.filter(
    (p) => p.transcript == null && p.error?.startsWith(UNREADABLE),
  ).length;
  // No speech found: trying again only makes sense while some audio is left.
  const noSpeech = m.status === "FAILED" && isNoSpeech(m.error);
  const audioLeft =
    noSpeech &&
    (await prisma.meetingNotePiece.count({
      where: { meetingNoteId: id, audio: { not: null } },
    })) > 0;
  const nextSeq = m.pieces.length > 0 ? m.pieces[m.pieces.length - 1].seq + 1 : 0;

  return (
    <div className="page-wrap">
      <header className="page-head">
        <div className="min-w-0">
          <h1 className="page-title">{title}</h1>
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

      <div className="mb-4">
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
          canRetry={isOwner && (!noSpeech || audioLeft)}
          noSpeech={noSpeech}
        />
      )}

      {m.status === "READY" && unreadable > 0 && (
        <p className="mb-4 rounded-lg bg-accent-soft px-3 py-2 text-sm text-accent-ink">
          {unreadable === 1
            ? "One part of the recording (a few minutes) couldn't be read, so it's missing from these notes."
            : `${unreadable} parts of the recording (a few minutes each) couldn't be read, so they're missing from these notes.`}
        </p>
      )}

      {m.status === "READY" && m.file && !report && (
        <div className="space-y-4">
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
        <div className="space-y-4">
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
        <details className="mt-4 panel-flush">
          <summary className="cursor-pointer select-none py-2 text-sm font-semibold text-ink">
            {uploaded ? "Uploaded notes" : "Transcript"}
            <span className="ml-2 text-xs font-normal text-muted-fg">
              {uploaded ? "as uploaded" : "as spoken, machine-made"}
              {!uploaded &&
                /^Speaker \d+:/m.test(transcript) &&
                "; speaker numbers restart every few minutes"}
            </span>
          </summary>
          <p className="whitespace-pre-wrap border-t border-line py-2 text-sm leading-relaxed text-ink">
            {transcript}
          </p>
        </details>
      )}
    </div>
  );
}
