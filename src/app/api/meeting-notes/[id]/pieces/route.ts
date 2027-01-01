// Receives one piece of a meeting recording while the meeting is still going
// (the recorder uploads every few minutes, so a closed tab loses at most the
// piece in progress), stores it, and transcribes it in the background so the
// notes are quick once the meeting ends.
//
// POST /api/meeting-notes/<id>/pieces?seq=<n>&ms=<duration>
// body: the raw audio, Content-Type: the recorder's MIME type.
//
// Retries are safe: a piece is unique on (meeting, seq) and an upload of a
// piece that already arrived changes nothing.

import { after } from "next/server";
import { auth } from "@/auth";
import { isApprovedUser } from "@/lib/approval";
import { prisma } from "@/lib/prisma";
import { audioFormat, noWordsMs } from "@/lib/meetingNotes";
import { transcribePiece } from "@/lib/meetingNotesJobs";

// The proxy buffers request bodies up to 10 MB (Next's default). A piece is a
// few minutes of compressed speech, well under 2 MB; anything near the cap is
// not one of ours.
const MAX_BYTES = 8 * 1024 * 1024;
// Anyone can record, and every piece is paid transcription: a meeting stops
// taking audio past this. Pieces close every 3-4 minutes, so 150 is ~9 hours.
const MAX_PIECES = 150;

/** For the recorder: how much of the latest audio, from part `from` on, has no words. */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  const user = session?.user;
  if (!user?.id) return new Response("Sign in required", { status: 401 });
  if (!(await isApprovedUser(user))) return new Response("Not allowed", { status: 403 });
  const { id } = await params;
  const from = Number(new URL(req.url).searchParams.get("from") ?? 0);
  if (!Number.isInteger(from) || from < 0) return new Response("Bad from", { status: 400 });
  const meeting = await prisma.meetingNote.findUnique({
    where: { id },
    select: {
      createdById: true,
      pieces: { where: { seq: { gte: from } }, orderBy: { seq: "desc" }, select: { transcript: true, durationMs: true } },
    },
  });
  if (!meeting) return new Response("No such meeting", { status: 404 });
  if (meeting.createdById !== user.id) return new Response("Not allowed", { status: 403 });
  return Response.json({ noWordsMs: noWordsMs(meeting.pieces) });
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  const user = session?.user;
  if (!user?.id) return new Response("Sign in required", { status: 401 });
  if (!(await isApprovedUser(user))) return new Response("Not allowed", { status: 403 });

  const { id } = await params;
  const url = new URL(req.url);
  const seq = Number(url.searchParams.get("seq"));
  const ms = Number(url.searchParams.get("ms"));
  const peak = Number(url.searchParams.get("peak") ?? NaN); // loudest level, NaN if not measured
  const mimeType = (req.headers.get("content-type") ?? "").slice(0, 100);
  // The cap rides on seq, which is unique per meeting, so parallel uploads
  // can't slip past it the way a count-then-insert could.
  if (!Number.isInteger(seq) || seq < 0) {
    return new Response("Bad seq", { status: 400 });
  }
  if (seq >= MAX_PIECES) {
    return new Response("This meeting has reached its length limit", { status: 413 });
  }
  if (!Number.isFinite(ms) || ms < 0) return new Response("Bad ms", { status: 400 });
  if (!audioFormat(mimeType)) return new Response("Unsupported audio", { status: 415 });

  const meeting = await prisma.meetingNote.findUnique({
    where: { id },
    select: { status: true, createdById: true },
  });
  if (!meeting) return new Response("No such meeting", { status: 404 });
  // Only the person recording the meeting adds audio to it.
  if (meeting.createdById !== user.id) return new Response("Not allowed", { status: 403 });

  const audio = new Uint8Array(await req.arrayBuffer());
  if (audio.length === 0) return new Response("Empty", { status: 400 });
  if (audio.length > MAX_BYTES) return new Response("Too large", { status: 413 });
  // Never more than the piece could physically hold (10 min).
  const durationMs = Math.min(Math.round(ms), 10 * 60 * 1000);

  const existing = await prisma.meetingNotePiece.findUnique({
    where: { meetingNoteId_seq: { meetingNoteId: id, seq } },
    select: { id: true },
  });
  if (existing) return Response.json({ ok: true, duplicate: true });
  if (meeting.status !== "RECORDING") {
    return new Response("This meeting has ended", { status: 409 });
  }

  try {
    const piece = await prisma.$transaction(async (tx) => {
      const p = await tx.meetingNotePiece.create({
        data: { meetingNoteId: id, seq, mimeType, durationMs, audio },
        select: { id: true },
      });
      await tx.meetingNote.update({
        where: { id },
        data: { durationMs: { increment: durationMs } },
      });
      return p;
    });
    // The only trace of a dead microphone once the audio is gone (20 Dec 2026).
    console.log(`meeting ${id} part ${seq}: ${audio.length} bytes, ${durationMs} ms, peak ${peak}`);
    after(() => transcribePiece(piece.id));
  } catch (e) {
    // Two copies of the same piece raced: the other one won, which is fine.
    if ((e as { code?: string }).code === "P2002") {
      return Response.json({ ok: true, duplicate: true });
    }
    throw e;
  }
  return Response.json({ ok: true });
}
