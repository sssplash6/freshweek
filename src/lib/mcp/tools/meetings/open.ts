import { NOT_FOUND, refused, type ToolResult } from "@/lib/mcp/define";
import { readReport, type MeetingReport } from "@/lib/meetingNotes";
import { meetingAccess, meetingPeople } from "@/lib/meetingNotesJobs";
import { meetingTitle } from "@/lib/meetingViews";
import { prisma } from "@/lib/prisma";

/** What the meeting tools ask before they do anything: whose it is, and how far along. */

export const OWNER_ONLY = "Only the person who added this meeting can do that.";
export const NOT_READY = "The notes aren't ready yet.";

export type OpenMeeting = {
  id: string;
  isOwner: boolean;
  /** What it is called on the page. */
  title: string;
  report: MeetingReport | null;
  updatedAt: Date;
  /** Its notes are an uploaded PDF and nothing else, as the page decides it. */
  isPdf: boolean;
  filename: string | null;
};

type Opened =
  | { refusal: ToolResult; meeting?: undefined }
  | { refusal?: undefined; meeting: OpenMeeting };

/**
 * The meeting, if this person may open it: by presence, admins included.
 *
 * `owner` is for what only whoever added it does. An attendee is told so,
 * because they can see the meeting; a stranger hears that there is none.
 * `ready` is for what the page offers only once the notes are there.
 */
export async function openMeeting(
  userId: string,
  id: string,
  {
    owner = false,
    ready = false,
    field = "meeting_id",
  }: { owner?: boolean; ready?: boolean; field?: string } = {},
): Promise<Opened> {
  const access = await meetingAccess(userId, id);
  const row =
    access &&
    (await prisma.meetingNote.findUnique({
      where: { id },
      select: {
        title: true,
        status: true,
        report: true,
        updatedAt: true,
        file: { select: { filename: true } },
      },
    }));
  if (!row) return { refusal: refused(NOT_FOUND, field) };
  if (owner && access !== "owner") return { refusal: refused(OWNER_ONLY) };
  if (ready && row.status !== "READY") return { refusal: refused(NOT_READY) };
  const report = readReport(row.report);
  return {
    meeting: {
      id,
      isOwner: access === "owner",
      title: meetingTitle(row),
      report,
      updatedAt: row.updatedAt,
      isPdf: row.file != null && report === null,
      filename: row.file?.filename ?? null,
    },
  };
}

/** The most platform accounts one list keeps: the action drops the rest without a word. */
export const MAX_ATTENDEES = 200;

/**
 * An attendee list as the website's picker makes one: people from the team, and
 * guests by email. A guest's address that belongs to somebody on the team is
 * that person. `already` are on the list now, and may have left the team since.
 */
export async function pickAttendees(
  ids: readonly string[],
  emails: readonly string[],
  already: readonly string[] = [],
): Promise<
  | { refusal: ToolResult }
  | { refusal?: undefined; userIds: string[]; emails: string[] }
> {
  const people = await meetingPeople();
  const known = new Set([...people.map((p) => p.id), ...already]);
  if (ids.some((id) => !known.has(id)))
    return { refusal: refused(NOT_FOUND, "attendee_ids") };
  const byEmail = new Map(people.map((p) => [p.email?.toLowerCase(), p.id]));
  const userIds = new Set(ids);
  const guests: string[] = [];
  for (const email of emails) {
    const member = byEmail.get(email.trim().toLowerCase());
    if (member) userIds.add(member);
    else guests.push(email);
  }
  if (userIds.size > MAX_ATTENDEES)
    return {
      refusal: refused(
        `At most ${MAX_ATTENDEES} people per meeting.`,
        "attendee_ids",
      ),
    };
  return { userIds: [...userIds], emails: guests };
}

/** Who is on the list, in words: names for the team, addresses for guests. */
export async function attendeesOf(meetingId: string) {
  const rows = await prisma.meetingNoteAttendee.findMany({
    where: { meetingNoteId: meetingId },
    orderBy: { createdAt: "asc" },
    select: {
      email: true,
      user: { select: { id: true, name: true, email: true } },
    },
  });
  return {
    people: rows.flatMap((r) => (r.user ? [r.user] : [])),
    guests: rows.flatMap((r) => (r.email ? [r.email] : [])),
  };
}
