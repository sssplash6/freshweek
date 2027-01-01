// Server-only: what the meeting pages show, for the pages and for anything else
// that shows a meeting. Both reads are by presence (lib/meetingNotesJobs.ts):
// admins see no more than anybody else. Approval is the caller's to ask.

import type { TodoView } from "@/app/meetings/_components/TodoList";
import { formatYmd, toYmd } from "@/lib/dates";
import { manageableUserIds } from "@/lib/manage";
import { WRITTEN_NOTES, readReport } from "@/lib/meetingNotes";
import {
  UNREADABLE,
  isStale,
  meetingAccess,
  meetingPeople,
  visibleMeetingsWhere,
} from "@/lib/meetingNotesJobs";
import { prisma } from "@/lib/prisma";

// ponytail: newest 300 only; add paging once the archive outgrows it.
export const MEETINGS_LIMIT = 300;

/** What a meeting is called: what somebody typed, else what its notes suggest. */
export function meetingTitle(m: {
  title: string | null;
  report: unknown;
  file: { filename: string } | null;
}): string {
  return (
    m.title ??
    readReport(m.report)?.title ??
    m.file?.filename.replace(/\.pdf$/i, "") ??
    "Untitled meeting"
  );
}

/** The meetings this person recorded, and the written ones they attended, newest first. */
export function meetingsOf(userId: string) {
  return prisma.meetingNote.findMany({
    where: visibleMeetingsWhere(userId),
    orderBy: { createdAt: "desc" },
    take: MEETINGS_LIMIT,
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
}

/** One meeting as this person may see it, or null when it isn't theirs to open. */
export async function loadMeeting(
  viewer: { id: string; email?: string | null },
  id: string,
) {
  const access = await meetingAccess(viewer.id, id);
  if (!access) return null;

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
          assignedTask: {
            select: { deadline: true, user: { select: { name: true } } },
          },
        },
      },
    },
  });
  if (!m) return null;

  const people = await meetingPeople();
  // Who this viewer may delegate a to-do to: the same rule as Assign on the
  // dashboard (admins anyone, a lead their members, everyone else nobody).
  const scope = await manageableUserIds({ id: viewer.id, email: viewer.email });
  const assignable =
    scope === "all" ? people : people.filter((p) => scope.has(p.id));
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
    people.push(
      ...gone.map((g) => ({
        id: g.id,
        name: g.name ?? g.email ?? "Unknown",
        email: g.email,
      })),
    );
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
          dueLabel: t.assignedTask.deadline
            ? formatYmd(toYmd(t.assignedTask.deadline))
            : null,
        }
      : null,
  }));

  return {
    m,
    isOwner: access === "owner",
    title: meetingTitle(m),
    report: readReport(m.report),
    people,
    assignable,
    userIds,
    emails,
    transcript,
    todos,
    uploaded:
      m.file != null || m.pieces.some((p) => p.mimeType === WRITTEN_NOTES),
    stale: isStale(m.status, m.updatedAt),
    unreadable: m.pieces.filter(
      (p) => p.transcript == null && p.error?.startsWith(UNREADABLE),
    ).length,
    nextSeq: m.pieces.length > 0 ? m.pieces[m.pieces.length - 1].seq + 1 : 0,
  };
}
