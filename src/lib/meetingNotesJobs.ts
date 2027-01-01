// Server-only: the database side of meeting notes. Who may record and read,
// transcribing an uploaded piece, and the end-of-meeting pass that turns the
// transcript into notes and to-dos.
//
// Both jobs run in `after()`, inside the web process, so a restart (every
// deploy) can cut one short. They are written to be re-run: a piece keeps its
// audio until its transcript is saved, and the end pass only transcribes what
// is still missing. A meeting stuck in PROCESSING past STALE_MS can be retried.

import { prisma } from "@/lib/prisma";
import { isCompanyEmail } from "@/lib/company";
import { notify } from "@/lib/notifications";
import { chatJson, isRejected, transcribeAudio } from "@/lib/openrouter";
import {
  REPORT_SCHEMA,
  WRITTEN_NOTES,
  audioFormat,
  barelyHeard,
  formatDuration,
  matchOwner,
  notesPrompt,
  nothingSaid,
  parseAiReport,
} from "@/lib/meetingNotes";

/** Below this a piece is a bare file header: nothing was captured. */
const EMPTY_PIECE_BYTES = 1024;

/**
 * Starts the error of a piece both models refused as a file. It keeps its
 * audio and no transcript, so every Retry tries it again, but it doesn't hold
 * up the notes: they are written without it and the page says so.
 */
export const UNREADABLE = "Unreadable audio:";

const MIC_HINT = "The microphone was probably off, too far away, or used by another call.";

/** How long PROCESSING may sit untouched before it counts as interrupted. */
export const STALE_MS = 10 * 60 * 1000;

/** A PROCESSING meeting nobody has touched for STALE_MS was cut short. */
export function isStale(status: string, updatedAt: Date): boolean {
  return status === "PROCESSING" && Date.now() - updatedAt.getTime() > STALE_MS;
}

/** A recording that got no audio for an hour (a part arrives every few minutes). */
export function isLeftOpen(status: string, updatedAt: Date): boolean {
  return status === "RECORDING" && Date.now() - updatedAt.getTime() > 60 * 60 * 1000;
}

/**
 * What this person may do with one meeting, by presence: "owner" for whoever
 * recorded it (manages everything), "attendee" for someone on its list (reads
 * and edits the notes and to-dos once they're written), null for everyone
 * else, admins included (the page 404s). Anyone may record a meeting.
 */
export async function meetingAccess(
  userId: string,
  meetingNoteId: string,
): Promise<"owner" | "attendee" | null> {
  const m = await prisma.meetingNote.findUnique({
    where: { id: meetingNoteId },
    select: {
      createdById: true,
      status: true,
      sentAt: true,
      attendees: { where: { userId }, select: { id: true } },
    },
  });
  if (!m) return null;
  if (m.createdById === userId) return "owner";
  const written = m.status === "READY" || m.sentAt != null;
  return written && m.attendees.length > 0 ? "attendee" : null;
}

/** The meetings this person may open: their own, and written ones they attended. */
export function visibleMeetingsWhere(userId: string) {
  return {
    OR: [
      { createdById: userId },
      {
        attendees: { some: { userId } },
        OR: [{ status: "READY" as const }, { sentAt: { not: null } }],
      },
    ],
  };
}

/** Everyone who can be named in a meeting: approved accounts with a name. */
export async function meetingPeople() {
  const users = await prisma.user.findMany({
    where: { name: { not: null } },
    select: { id: true, name: true, email: true, approvedAt: true },
    orderBy: { name: "asc" },
  });
  return users
    .filter((u) => u.approvedAt != null || isCompanyEmail(u.email))
    .map((u) => ({ id: u.id, name: u.name!, email: u.email }));
}

/** Attendee names (people) and emails (guests), for prompts and key terms. */
async function attendeeInfo(meetingNoteId: string) {
  const rows = await prisma.meetingNoteAttendee.findMany({
    where: { meetingNoteId },
    select: { email: true, user: { select: { id: true, name: true } } },
  });
  return {
    users: rows.flatMap((r) => (r.user ? [r.user] : [])),
    guests: rows.flatMap((r) => (r.email ? [r.email] : [])),
  };
}

/**
 * Transcribe one stored piece, if it still needs it. Saves the text and drops
 * the audio in the same write, unless hardly a word came back: then the audio
 * stays until the notes are written, as the only trace of what went wrong. On
 * failure records the error and keeps the audio for a retry. "refused" means
 * the providers rejected the file itself.
 */
export async function transcribePiece(
  pieceId: string,
): Promise<"ok" | "refused" | "failed"> {
  const piece = await prisma.meetingNotePiece.findUnique({
    where: { id: pieceId },
    select: {
      meetingNoteId: true,
      mimeType: true,
      durationMs: true,
      audio: true,
      transcript: true,
    },
  });
  if (!piece) return "failed";
  if (piece.transcript != null) return "ok";

  const format = audioFormat(piece.mimeType);
  if (!piece.audio || !format) {
    await prisma.meetingNotePiece.update({
      where: { id: pieceId },
      data: { error: piece.audio ? "Unsupported audio format." : "Audio missing." },
    });
    return "failed";
  }

  if (piece.audio.length < EMPTY_PIECE_BYTES) {
    await prisma.meetingNotePiece.update({
      where: { id: pieceId },
      data: { transcript: "", audio: null, error: null },
    });
    return "ok";
  }

  try {
    const [{ users }, everyone] = await Promise.all([
      attendeeInfo(piece.meetingNoteId),
      meetingPeople(),
    ]);
    const names = [
      ...users.map((u) => u.name ?? ""),
      ...everyone.map((u) => u.name),
      "Freshman Academy",
      "FreshWeek",
    ];
    const text = await transcribeAudio(piece.audio, format, names);
    await prisma.meetingNotePiece.update({
      where: { id: pieceId },
      data: {
        transcript: text,
        error: null,
        ...(!barelyHeard({ transcript: text, durationMs: piece.durationMs }) && { audio: null }),
      },
    });
    return "ok";
  } catch (e) {
    console.error(`transcribePiece ${pieceId} failed`, e);
    const message = String(e instanceof Error ? e.message : e).slice(0, 400);
    const refused = isRejected(e);
    await prisma.meetingNotePiece.update({
      where: { id: pieceId },
      data: { error: refused ? `${UNREADABLE} ${message}` : message },
    });
    return refused ? "refused" : "failed";
  }
}

/** "Tuesday, 2026-12-01" for the meeting's Tashkent calendar day. */
function meetingDay(at: Date): string {
  const tash = new Date(at.getTime() + 5 * 3_600_000);
  const weekday = tash.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
  return `${weekday}, ${tash.toISOString().slice(0, 10)}`;
}

async function fail(id: string, error: string) {
  await prisma.meetingNote.update({
    where: { id },
    data: { status: "FAILED", error: error.slice(0, 500) },
  });
}

/**
 * The end-of-meeting pass, for a meeting already claimed as PROCESSING:
 * transcribe what is missing, write the notes, replace the to-dos nobody has
 * delegated yet (delegated ones stay), mark it READY and tell its recorder.
 */
export async function processMeeting(id: string): Promise<void> {
  try {
    const pieces = await prisma.meetingNotePiece.findMany({
      where: { meetingNoteId: id },
      orderBy: { seq: "asc" },
      select: { id: true, transcript: true, mimeType: true },
    });
    if (pieces.length === 0) return fail(id, "Nothing was recorded.");
    const written = pieces.some((p) => p.mimeType === WRITTEN_NOTES);

    let refused = 0;
    for (const [i, p] of pieces.entries()) {
      if (p.transcript != null) continue;
      let result = await transcribePiece(p.id);
      if (result === "failed") result = await transcribePiece(p.id);
      if (result === "refused") {
        refused++;
        continue;
      }
      if (result === "failed") {
        return fail(
          id,
          `Couldn't transcribe part ${i + 1} of ${pieces.length}. Its audio is kept, so Retry picks up from there.`,
        );
      }
      // Touch the row so a long backlog doesn't look stalled.
      await prisma.meetingNote.update({ where: { id }, data: { error: null } });
    }

    const texts = await prisma.meetingNotePiece.findMany({
      where: { meetingNoteId: id },
      orderBy: { seq: "asc" },
      select: { transcript: true, error: true, durationMs: true },
    });
    const transcript = texts
      .map((t) => t.transcript?.trim() ?? "")
      .filter(Boolean)
      .join("\n\n");
    // A few stray words in a long recording: notes from them would be made up.
    const durationMs = texts.reduce((sum, t) => sum + (t.transcript == null ? 0 : t.durationMs), 0);
    const barely = !written && nothingSaid(texts);
    if (!transcript || barely) {
      // Parts that kept their audio are listened to again on Retry.
      await prisma.meetingNotePiece.updateMany({
        where: { meetingNoteId: id, audio: { not: null }, transcript: { not: null } },
        data: { transcript: null },
      });
    }
    if (!transcript) {
      const why = texts.find((t) => t.error?.startsWith(UNREADABLE))?.error;
      return fail(
        id,
        refused > 0 && why
          ? `The transcription service couldn't read the recording. ${why}`
          : `No speech was picked up in the recording. ${MIC_HINT}`,
      );
    }

    if (barely) {
      return fail(
        id,
        `Almost no speech was picked up in ${formatDuration(durationMs)} of recording, so there is nothing to write notes from. ${MIC_HINT}`,
      );
    }

    const meeting = await prisma.meetingNote.findUniqueOrThrow({
      where: { id },
      select: { createdAt: true, createdById: true, title: true },
    });
    const [{ users, guests }, everyone] = await Promise.all([
      attendeeInfo(id),
      meetingPeople(),
    ]);
    const prompt = notesPrompt({
      transcript,
      attendees: [...users.map((u) => u.name ?? "").filter(Boolean), ...guests],
      meetingDay: meetingDay(meeting.createdAt),
      written,
    });
    const ask = () =>
      chatJson({ ...prompt, schemaName: "meeting_notes", schema: REPORT_SCHEMA }).then(
        parseAiReport,
      );
    const { report, todos } = await ask().catch((e) => {
      console.error(`processMeeting ${id}: notes attempt 1 failed`, e);
      return ask();
    });

    await prisma.$transaction(async (tx) => {
      const kept = await tx.meetingNoteTodo.findMany({
        where: { meetingNoteId: id, assignedTaskId: { not: null } },
        select: { title: true },
      });
      const keptTitles = new Set(kept.map((k) => k.title.trim().toLowerCase()));
      await tx.meetingNoteTodo.deleteMany({
        where: { meetingNoteId: id, assignedTaskId: null },
      });
      const fresh = todos.filter((t) => !keptTitles.has(t.task.toLowerCase()));
      await tx.meetingNoteTodo.createMany({
        data: fresh.map((t, i) => ({
          meetingNoteId: id,
          position: kept.length + i,
          title: t.task,
          ownerName: t.owner || null,
          suggestedUserId: matchOwner(t.owner, users, everyone),
          due: t.due ? new Date(`${t.due}T00:00:00Z`) : null,
        })),
      });
      await tx.meetingNotePiece.updateMany({
        where: { meetingNoteId: id, transcript: { not: null }, audio: { not: null } },
        data: { audio: null },
      });
      await tx.meetingNote.update({
        where: { id },
        data: { report, status: "READY", error: null },
      });
      if (meeting.createdById) {
        await notify(
          tx,
          meeting.createdById,
          "MEETING",
          `Notes are ready for "${meeting.title ?? report.title}". Review them on the Meetings page and send them to the attendees.`,
        );
      }
    });
  } catch (e) {
    console.error(`processMeeting ${id} failed`, e);
    await fail(
      id,
      `Couldn't write the notes: ${e instanceof Error ? e.message : String(e)}`,
    ).catch(() => {});
  }
}
