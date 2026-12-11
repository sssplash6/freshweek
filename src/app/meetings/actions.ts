"use server";

// Meeting notes: everything done to a meeting besides uploading audio (that is
// the route handler under /api/meeting-notes). Anyone on the platform may
// record, or upload notes from a meeting held elsewhere (a PDF, shown as it
// is, or text that notes are written from). Whoever recorded a meeting runs it (attendees, sending, rewriting,
// deleting); everyone in it may edit the notes and the to-dos.
// Expected refusals come back as { ok: false, error } so the page can show them.

import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { isApprovedUser } from "@/lib/approval";
import { manageableUserIds } from "@/lib/manage";
import { notify } from "@/lib/notifications";
import { sendEmail, sendEmails } from "@/lib/email";
import { formatDateTimeTz, formatYmd, toYmd } from "@/lib/dates";
import { ActionError, actionResult, type ActionResult } from "@/lib/actionResult";
import {
  MAX_PDF_BYTES,
  formatDuration,
  isEmail,
  isPdf,
  normalizeReport,
  notesEmailText,
  readReport,
  WRITTEN_NOTES,
  type MeetingReport,
} from "@/lib/meetingNotes";
import { STALE_MS, meetingAccess, processMeeting } from "@/lib/meetingNotesJobs";

// Limits that keep an open feature from becoming a mailer or a transcription
// bill: every approved account can record, so caps stand in for the admin
// gate this used to have. The key's spend cap in OpenRouter is the backstop.
const MAX_GUESTS = 25;
const MEETINGS_PER_DAY = 10;
const RESEND_COOLDOWN_MS = 30 * 60 * 1000;
// Uploaded notes: a two-hour transcript is about 120k characters.
const MAX_NOTES_CHARS = 200_000;
// Serialises one person's meeting starts, so parallel requests can't all pass
// the daily count before any of them lands (pattern from payroll/actions.ts).
const MEETING_LOCK_NAMESPACE = 6_310_417;

async function requireUser() {
  const session = await auth();
  const user = session?.user;
  if (!user?.id) throw new Error("Not authenticated");
  if (!(await isApprovedUser(user))) throw new Error("Not authorized");
  return { session: session!, userId: user.id };
}

/** Only the person who recorded a meeting manages it. */
async function requireOwner(meetingId: string) {
  const me = await requireUser();
  const m = await prisma.meetingNote.findUnique({
    where: { id: meetingId },
    select: { createdById: true },
  });
  if (!m || m.createdById !== me.userId) throw new Error("Not authorized");
  return me;
}

/** The recorder or anyone on the attendee list, once the notes exist. */
async function requireMember(meetingId: string) {
  const me = await requireUser();
  if (!(await meetingAccess(me.userId, meetingId))) throw new Error("Not authorized");
  return me;
}

/** The same, reached through one of the meeting's to-dos (null if it's gone). */
async function requireTodoMember(todoId: string) {
  const todo = await prisma.meetingNoteTodo.findUnique({
    where: { id: todoId },
    select: { meetingNoteId: true },
  });
  if (!todo) {
    await requireUser();
    return null;
  }
  return { ...(await requireMember(todo.meetingNoteId)), meetingId: todo.meetingNoteId };
}

function refresh(id?: string) {
  revalidatePath("/meetings");
  if (id) revalidatePath(`/meetings/${id}`);
}

/** Clean an attendee list: real accounts only, valid guest emails, no repeats. */
async function cleanAttendees(userIds: string[], emails: string[]) {
  const ids = [...new Set(userIds.filter(Boolean))].slice(0, 200);
  const found = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, email: true },
  });
  if (found.length !== ids.length) throw new ActionError("Someone on the list no longer exists.");
  const taken = new Set(found.map((u) => u.email?.toLowerCase()));
  const guests = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  const bad = guests.find((e) => !isEmail(e));
  if (bad) throw new ActionError(`"${bad}" isn't a valid email address.`);
  // A guest email that belongs to an account is that person, not a guest.
  const outside = guests.filter((e) => !taken.has(e));
  if (outside.length > MAX_GUESTS) {
    throw new ActionError(`At most ${MAX_GUESTS} guests per meeting.`);
  }
  return { ids, guests: outside };
}

/** An uploaded notes file, checked: a real PDF under the cap. */
async function readPdf(file: Blob, name: string) {
  if (file.size > MAX_PDF_BYTES) throw new ActionError("That PDF is over 8 MB.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isPdf(bytes)) throw new ActionError("That file isn't a PDF.");
  return { filename: name.trim().slice(0, 200) || "notes.pdf", size: bytes.length, bytes };
}

/**
 * Start a meeting: optional title and attendees. Returns its id. Uploads skip
 * recording: a `pdf` is stored and the meeting is done (the PDF is its notes);
 * `notes` text is stored as the transcript and notes are written from it.
 */
export async function createMeetingNote(input: {
  title: string;
  userIds: string[];
  emails: string[];
  notes?: string;
  pdf?: Blob;
  pdfName?: string;
}): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const { userId } = await requireUser();
  let id = "";
  const res = await actionResult(async () => {
    const pdf = input.pdf ? await readPdf(input.pdf, input.pdfName ?? "") : null;
    // A UTF-16 file read as UTF-8 is full of NULs, which Postgres text refuses.
    const notes = input.notes?.replaceAll("\0", "").trim();
    if (input.notes != null && !notes) throw new ActionError("Paste the notes or pick a file first.");
    if (notes && notes.length > MAX_NOTES_CHARS) {
      throw new ActionError("Those notes are too long. Split them into separate meetings.");
    }
    const { ids, guests } = await cleanAttendees(input.userIds, input.emails);
    // ponytail: the daily count reads live rows, so deleting meetings frees
    // starts; it guards against accidents, while spend is capped on the key.
    id = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(${MEETING_LOCK_NAMESPACE}::int4, hashtext(${userId}))) AS _lock`;
      const today = await tx.meetingNote.count({
        where: { createdById: userId, createdAt: { gt: new Date(Date.now() - 86_400_000) } },
      });
      if (today >= MEETINGS_PER_DAY) {
        throw new ActionError(
          `You've started ${MEETINGS_PER_DAY} meetings in the last 24 hours. Try again later.`,
        );
      }
      const row = await tx.meetingNote.create({
        data: {
          title:
            input.title.trim().slice(0, 120) ||
            pdf?.filename.replace(/\.pdf$/i, "").slice(0, 120) ||
            null,
          createdById: userId,
          ...(pdf && { status: "READY" as const, file: { create: pdf } }),
          ...(notes && {
            status: "PROCESSING" as const,
            pieces: {
              create: { seq: 0, mimeType: WRITTEN_NOTES, durationMs: 0, transcript: notes },
            },
          }),
          attendees: {
            create: [
              ...ids.map((u) => ({ userId: u })),
              ...guests.map((email) => ({ email })),
            ],
          },
        },
        select: { id: true },
      });
      return row.id;
    });
    if (notes) after(() => processMeeting(id));
  });
  refresh();
  return res.ok ? { ok: true, id } : res;
}

/** Replace the attendee list (any time: it decides who the notes go to). */
export async function setMeetingAttendees(
  id: string,
  userIds: string[],
  emails: string[],
): Promise<ActionResult> {
  await requireOwner(id);
  const res = await actionResult(async () => {
    const { ids, guests } = await cleanAttendees(userIds, emails);
    await prisma.$transaction([
      prisma.meetingNoteAttendee.deleteMany({ where: { meetingNoteId: id } }),
      prisma.meetingNoteAttendee.createMany({
        data: [
          ...ids.map((u) => ({ meetingNoteId: id, userId: u })),
          ...guests.map((email) => ({ meetingNoteId: id, email })),
        ],
      }),
    ]);
  });
  refresh(id);
  return res;
}

export async function renameMeetingNote(id: string, title: string): Promise<ActionResult> {
  await requireMember(id);
  await prisma.meetingNote.update({
    where: { id },
    data: { title: title.trim().slice(0, 120) || null },
  });
  refresh(id);
  return { ok: true };
}

/** Swap a PDF meeting's file for a corrected one (anyone in the meeting). */
export async function replaceMeetingPdf(
  id: string,
  file: Blob,
  name: string,
): Promise<ActionResult> {
  await requireMember(id);
  const res = await actionResult(async () => {
    const pdf = await readPdf(file, name);
    const updated = await prisma.meetingNoteFile.updateMany({
      where: { meetingNoteId: id },
      data: { ...pdf, createdAt: new Date() },
    });
    if (updated.count === 0) throw new ActionError("This meeting has no PDF to replace.");
  });
  refresh(id);
  return res;
}

/** Recording is over: claim the meeting and write the notes in the background. */
export async function endMeetingNote(id: string): Promise<ActionResult> {
  await requireOwner(id);
  const res = await actionResult(async () => {
    const pieces = await prisma.meetingNotePiece.count({ where: { meetingNoteId: id } });
    if (pieces === 0) throw new ActionError("Nothing was recorded yet.");
    const claimed = await prisma.meetingNote.updateMany({
      where: { id, status: "RECORDING" },
      data: { status: "PROCESSING", error: null },
    });
    if (claimed.count === 0) throw new ActionError("This meeting has already ended.");
    after(() => processMeeting(id));
  });
  refresh(id);
  return res;
}

/** Try again after a failure, or after a restart cut the work short. */
export async function retryMeetingNote(id: string): Promise<ActionResult> {
  await requireOwner(id);
  const res = await actionResult(async () => {
    const claimed = await prisma.meetingNote.updateMany({
      where: {
        id,
        OR: [
          { status: "FAILED" },
          { status: "PROCESSING", updatedAt: { lt: new Date(Date.now() - STALE_MS) } },
        ],
      },
      data: { status: "PROCESSING", error: null },
    });
    if (claimed.count === 0) throw new ActionError("It's already being worked on.");
    after(() => processMeeting(id));
  });
  refresh(id);
  return res;
}

/** Write the notes again from the transcript. Undelegated to-dos are replaced. */
export async function regenerateMeetingNotes(id: string): Promise<ActionResult> {
  await requireOwner(id);
  const res = await actionResult(async () => {
    const claimed = await prisma.meetingNote.updateMany({
      where: { id, status: "READY", pieces: { some: {} } },
      data: { status: "PROCESSING", error: null },
    });
    if (claimed.count === 0) throw new ActionError("There's nothing to rewrite the notes from.");
    after(() => processMeeting(id));
  });
  refresh(id);
  return res;
}

/**
 * Save hand edits to the notes. `version` is the updatedAt the editor opened
 * (ISO): several people may edit, and a save over someone else's newer one
 * is refused instead of silently discarding it.
 */
export async function saveMeetingReport(
  id: string,
  report: MeetingReport,
  version: string,
): Promise<ActionResult> {
  await requireMember(id);
  const res = await actionResult(async () => {
    let clean: MeetingReport;
    try {
      clean = normalizeReport(report);
    } catch {
      throw new ActionError("Keep at least a summary or one discussion topic.");
    }
    const updated = await prisma.meetingNote.updateMany({
      where: { id, status: "READY", updatedAt: new Date(version) },
      data: { report: clean },
    });
    if (updated.count === 0) {
      throw new ActionError(
        "Someone changed these notes while you were editing. Copy your changes, reload the page and edit again.",
      );
    }
  });
  refresh(id);
  return res;
}

function parseDue(due: string | null | undefined): Date | null {
  if (!due) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) throw new ActionError("Invalid date.");
  const d = new Date(`${due}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new ActionError("Invalid date.");
  return d;
}

export async function addMeetingTodo(id: string, title: string): Promise<ActionResult> {
  await requireMember(id);
  const res = await actionResult(async () => {
    const clean = title.trim().slice(0, 300);
    if (!clean) throw new ActionError("Write the to-do first.");
    const last = await prisma.meetingNoteTodo.findFirst({
      where: { meetingNoteId: id },
      orderBy: { position: "desc" },
      select: { position: true },
    });
    await prisma.meetingNoteTodo.create({
      data: { meetingNoteId: id, title: clean, position: (last?.position ?? -1) + 1 },
    });
  });
  refresh(id);
  return res;
}

/** Edit a to-do that hasn't been delegated yet. */
export async function updateMeetingTodo(
  todoId: string,
  data: { title: string; due: string | null; suggestedUserId: string | null },
): Promise<ActionResult> {
  const owner = await requireTodoMember(todoId);
  if (!owner) return { ok: false, error: "That to-do is gone." };
  const meetingId = owner.meetingId;
  const res = await actionResult(async () => {
    const title = data.title.trim().slice(0, 300);
    if (!title) throw new ActionError("A to-do needs a title.");
    const todo = await prisma.meetingNoteTodo.findUnique({
      where: { id: todoId },
      select: { assignedTaskId: true },
    });
    if (!todo) throw new ActionError("That to-do is gone.");
    if (todo.assignedTaskId) throw new ActionError("It's already been delegated.");
    await prisma.meetingNoteTodo.update({
      where: { id: todoId },
      data: { title, due: parseDue(data.due), suggestedUserId: data.suggestedUserId || null },
    });
  });
  refresh(meetingId);
  return res;
}

export async function deleteMeetingTodo(todoId: string): Promise<ActionResult> {
  const owner = await requireTodoMember(todoId);
  if (!owner) return { ok: true }; // already gone
  // Deleting a delegated to-do only drops the row; the task stays assigned.
  await prisma.meetingNoteTodo.deleteMany({ where: { id: todoId } });
  refresh(owner.meetingId);
  return { ok: true };
}

/**
 * Delegate a to-do: assign it to someone as a weekly task (the same kind the
 * dashboard's Assign creates, with the same permission check: admins may
 * assign to anyone, a lead to their members, nobody else to anyone), notify
 * them, and link the task to the to-do so it can't be delegated twice.
 */
export async function delegateMeetingTodo(
  todoId: string,
  assigneeId: string,
  title: string,
  due: string | null,
): Promise<ActionResult> {
  const owner = await requireTodoMember(todoId);
  if (!owner) return { ok: false, error: "That to-do is gone." };
  const { session, userId } = owner;
  let meetingId: string | undefined;
  const res = await actionResult(async () => {
    if (!assigneeId) throw new ActionError("Pick who it goes to.");
    const scope = await manageableUserIds({ id: userId, email: session.user?.email });
    if (scope !== "all" && !scope.has(assigneeId)) {
      throw new ActionError("You can only assign to people you manage.");
    }
    const clean = title.trim().slice(0, 300);
    if (!clean) throw new ActionError("A to-do needs a title.");
    const deadline = parseDue(due);

    const todo = await prisma.meetingNoteTodo.findUnique({
      where: { id: todoId },
      select: {
        meetingNoteId: true,
        meetingNote: { select: { title: true, report: true, createdAt: true } },
      },
    });
    if (!todo) throw new ActionError("That to-do is gone.");
    meetingId = todo.meetingNoteId;
    const meetingTitle =
      todo.meetingNote.title ?? readReport(todo.meetingNote.report)?.title ?? "Meeting";
    const day = formatYmd(toYmd(todo.meetingNote.createdAt));

    await prisma.$transaction(async (tx) => {
      const task = await tx.assignedTask.create({
        data: {
          userId: assigneeId,
          assignedById: userId,
          title: clean,
          note: `From the meeting "${meetingTitle}" on ${day}.`,
          scope: "WEEKLY",
          deadline,
        },
        select: { id: true },
      });
      const linked = await tx.meetingNoteTodo.updateMany({
        where: { id: todoId, assignedTaskId: null },
        data: { assignedTaskId: task.id, title: clean, due: deadline },
      });
      if (linked.count === 0) throw new ActionError("It's already been delegated.");
      await notify(
        tx,
        assigneeId,
        "TASK_ASSIGNED",
        `You were assigned a weekly goal from the meeting "${meetingTitle}": "${clean}"${
          deadline ? `, due ${formatYmd(toYmd(deadline))}` : ""
        }.`,
      );
    });
  });
  refresh(meetingId);
  revalidatePath("/dashboard");
  return res;
}

/** Email the notes to every attendee and notify the ones on the platform. */
export async function sendMeetingNotes(id: string): Promise<ActionResult> {
  await requireOwner(id);
  const res = await actionResult(async () => {
    const m = await prisma.meetingNote.findUnique({
      where: { id },
      select: {
        title: true,
        status: true,
        report: true,
        sentAt: true,
        createdAt: true,
        durationMs: true,
        createdBy: { select: { name: true, email: true } },
        pieces: { where: { mimeType: WRITTEN_NOTES }, select: { id: true }, take: 1 },
        file: { select: { filename: true, bytes: true } },
        attendees: {
          select: { email: true, user: { select: { id: true, name: true, email: true } } },
        },
        todos: {
          orderBy: { position: "asc" },
          select: {
            title: true,
            ownerName: true,
            due: true,
            suggestedUser: { select: { name: true } },
            assignedTask: { select: { user: { select: { name: true } } } },
          },
        },
      },
    });
    if (!m) throw new ActionError("That meeting is gone.");
    const report = readReport(m.report);
    if (m.status !== "READY" || (!report && !m.file)) {
      throw new ActionError("The notes aren't ready yet.");
    }

    const people = m.attendees.flatMap((a) => (a.user?.email ? [a.user] : []));
    const guests = m.attendees.flatMap((a) => (a.email ? [a.email] : []));
    if (people.length + guests.length === 0) {
      throw new ActionError("Add the attendees first: the notes go to them.");
    }

    const title = m.title ?? report?.title ?? m.file?.filename ?? "Meeting";
    const uploaded = m.pieces.length > 0 || m.file != null;
    const base = {
      title,
      uploaded,
      when: [
        `${formatDateTimeTz(m.createdAt)} (Tashkent)`,
        m.durationMs > 0 ? formatDuration(m.durationMs) : null,
        `${uploaded ? "uploaded" : "recorded"} by ${m.createdBy?.name ?? m.createdBy?.email ?? "a FreshWeek user"}`,
      ]
        .filter(Boolean)
        .join(", "),
      attendees: [...people.map((p) => p.name ?? p.email!), ...guests],
      report,
      todos: m.todos.map((t) => ({
        title: t.title,
        owner: t.assignedTask?.user.name ?? t.suggestedUser?.name ?? t.ownerName,
        due: t.due ? formatYmd(toYmd(t.due)) : null,
      })),
    };
    const link = `${process.env.AUTH_URL ?? "https://www.freshweek.org"}/meetings/${id}`;
    const subject = `Meeting notes: ${title}`;
    // Claim the send in one write before any mail goes out, so two clicks (or
    // two tabs) can't both pass the cooldown. ponytail: one cooldown per
    // meeting; track sends per attendee if "send to the newly added ones"
    // is needed sooner than this.
    const claimed = await prisma.meetingNote.updateMany({
      where: {
        id,
        status: "READY",
        OR: [{ sentAt: null }, { sentAt: { lt: new Date(Date.now() - RESEND_COOLDOWN_MS) } }],
      },
      data: { sentAt: new Date() },
    });
    if (claimed.count === 0) {
      const since = m.sentAt ? Date.now() - m.sentAt.getTime() : 0;
      const wait = Math.max(1, Math.ceil((RESEND_COOLDOWN_MS - since) / 60_000));
      throw new ActionError(
        `The notes went out a moment ago. You can send them again in ${wait} min.`,
      );
    }

    const mails = [
      ...people.map((p) => ({ to: p.email!, subject, text: notesEmailText({ ...base, link }) })),
      ...guests.map((to) => ({ to, subject, text: notesEmailText(base) })),
    ];
    let ok = true;
    if (m.file) {
      // Resend's batch endpoint takes no attachments, so a PDF goes one mail
      // at a time. ponytail: paced for Resend's 2 requests/s, about 30 s for
      // a full 45-person list; one mail to everyone if lists grow past that.
      const attachments = [{ filename: m.file.filename, bytes: m.file.bytes }];
      for (const [i, mail] of mails.entries()) {
        if (i > 0) await new Promise((r) => setTimeout(r, 600));
        ok = (await sendEmail({ ...mail, attachments })) && ok;
      }
    } else {
      ok = await sendEmails(mails);
    }
    if (!ok) {
      await prisma.meetingNote.update({ where: { id }, data: { sentAt: m.sentAt } });
      throw new ActionError("Some emails didn't go out. Try sending again.");
    }

    await notify(
      prisma,
      people.map((p) => p.id),
      "MEETING",
      `Notes from the meeting "${title}" are in your email and on the Meetings page.`,
    );
  });
  refresh(id);
  return res;
}

export async function deleteMeetingNote(id: string): Promise<ActionResult> {
  await requireOwner(id);
  await prisma.meetingNote.deleteMany({ where: { id } });
  refresh();
  return { ok: true };
}
