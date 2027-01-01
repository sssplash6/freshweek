import * as z from "zod";

import {
  createMeetingNote,
  deleteMeetingNote,
  endMeetingNote,
  regenerateMeetingNotes,
  renameMeetingNote,
  replaceMeetingPdf,
  retryMeetingNote,
  saveMeetingReport,
  sendMeetingNotes,
  setMeetingAttendees,
} from "@/app/meetings/actions";
import type { ToolContext } from "@/lib/mcp/context";
import {
  data,
  defineTool,
  done,
  fromActionState,
  id,
  NOT_FOUND,
  pageOf,
  paging,
  refused,
  unsure,
  siteUrl,
  type AnyTool,
  type ToolResult,
} from "@/lib/mcp/define";
import {
  attendeesOf,
  MAX_ATTENDEES,
  openMeeting,
  pickAttendees,
} from "@/lib/mcp/tools/meetings/open";
import { todoTools } from "@/lib/mcp/tools/meetings/todos";
import { emailIsOn } from "@/lib/mcp/tools/changes";
import { withUpload } from "@/lib/mcp/uploads";
import {
  loadMeeting,
  MEETINGS_LIMIT,
  meetingsOf,
  meetingTitle,
} from "@/lib/meetingViews";
import { openRouterConfigured } from "@/lib/openrouter";
import { prisma } from "@/lib/prisma";

/** Meetings, their notes and the to-dos that come out of them. */

const everyone = () => true;
const meetingId = id("The meeting, from list_meetings.");
const pageOfMeeting = (meeting: string) => siteUrl(`/meetings/${meeting}`);
const minutes = (ms: number) => Math.round(ms / 60_000);

const NO_AI =
  "This server isn't set up to transcribe or write notes, so recordings and pasted text can't be turned into notes yet.";

/** The page's words for where a meeting stands, for whoever added it. */
const STATUS: Record<string, string> = {
  RECORDING: "recording",
  PROCESSING: "writing_notes",
  FAILED: "needs_a_retry",
};

const listMeetings = defineTool({
  name: "list_meetings",
  title: "List meetings",
  description: `The meetings the signed-in person added, and the ones they were in once the notes are written, newest first. Nobody else's, admins included. status is only on the ones they added: recording, writing_notes, needs_a_retry, not_sent_yet or sent. It reaches back over the latest ${MEETINGS_LIMIT}, as the website does.`,
  group: "meetings",
  keywords: "notes transcript summary last",
  kind: "read",
  input: z
    .object({
      query: z
        .string()
        .trim()
        .max(120)
        .optional()
        .describe("Part of a title. Leave out for all."),
      ...paging(100, 25),
    })
    .strict(),
  available: everyone,
  run: async ({ user }, { query, limit, offset }) => {
    const all = (await meetingsOf(user.id)).map((m) => ({
      ...m,
      shown: meetingTitle(m),
    }));
    const needle = query?.toLowerCase();
    const { items, ...page } = pageOf(
      needle ? all.filter((m) => m.shown.toLowerCase().includes(needle)) : all,
      { limit, offset },
    );
    return data(
      {
        meetings: items.map((m) => {
          const added = m.createdById === user.id;
          return {
            id: m.id,
            title: m.shown,
            at: m.createdAt,
            you_added_it: added,
            ...(added && {
              status: STATUS[m.status] ?? (m.sentAt ? "sent" : "not_sent_yet"),
            }),
            notes_are_a_pdf: m.file !== null,
            recorded_minutes: minutes(m.durationMs),
            attendees: m._count.attendees,
            todos: m._count.todos,
          };
        }),
        ...page,
      },
      openRouterConfigured() ? undefined : NO_AI,
    );
  },
});

/** What one answer carries of a transcript. Quotes and line breaks double in JSON, and it must still fit. */
const TRANSCRIPT_CHARS = 18_000;
/** Notes longer than this would push the whole answer over the cap. */
const NOTES_CHARS = 25_000;

const getMeeting = defineTool({
  name: "get_meeting",
  title: "Read a meeting",
  description: `One meeting: status, attendees, the written notes and the to-dos with who has them. Only for whoever added it and, once written, its attendees. part "transcript" gives what was said or pasted, ${TRANSCRIPT_CHARS} characters at a time. Notes that are a PDF, and recording, are opened by the person at the addresses given. While notes are being written, ask again in half a minute.`,
  group: "meetings",
  keywords: "notes transcript summary",
  kind: "read",
  input: z
    .object({
      meeting_id: meetingId,
      part: z
        .enum(["notes", "transcript"])
        .default("notes")
        .describe(
          "notes: everything but the transcript. transcript: only the text the notes were written from.",
        ),
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          "For the transcript: the character to go on from, next_offset of the answer before.",
        ),
    })
    .strict(),
  available: everyone,
  run: async (ctx, { meeting_id, part, offset }) => {
    const found = await loadMeeting(ctx.user, meeting_id);
    if (!found) return refused(NOT_FOUND, "meeting_id");
    return part === "transcript"
      ? transcriptOf(meeting_id, found, offset)
      : notesOf(ctx, meeting_id, found);
  },
});

type Loaded = NonNullable<Awaited<ReturnType<typeof loadMeeting>>>;

function transcriptOf(
  meeting: string,
  { m, title, transcript, uploaded }: Loaded,
  offset: number,
): ToolResult {
  // The page has none while it is still being recorded.
  const text = m.status === "RECORDING" ? "" : transcript;
  if (!text) return refused("This meeting has no transcript to read.");
  const end = offset + TRANSCRIPT_CHARS;
  return data(
    {
      id: meeting,
      title,
      text: text.slice(offset, end),
      total_characters: text.length,
      next_offset: end < text.length ? end : null,
    },
    uploaded
      ? "As it was uploaded."
      : "Machine-made, as spoken. Speaker numbers restart every few minutes.",
  );
}

async function notesOf(
  { facts }: ToolContext,
  meeting: string,
  found: Loaded,
): Promise<ToolResult> {
  const { m, isOwner, report, people } = found;
  const ready = m.status === "READY";
  const nameOf = new Map(people.map((p) => [p.id, p.name]));
  const person = (one: string | null) =>
    one && nameOf.has(one) ? { id: one, name: nameOf.get(one) } : null;
  const notes = report && {
    summary: report.summary,
    topics: report.topics,
    decisions: report.decisions,
    takeaways: report.takeaways,
    open_questions: report.openQuestions,
  };
  const tooLong = JSON.stringify(notes).length > NOTES_CHARS;

  return data(
    {
      id: meeting,
      title: found.title,
      url: pageOfMeeting(meeting),
      at: m.createdAt,
      status: ready ? "ready" : STATUS[m.status],
      ...(m.error && !ready && { problem: m.error }),
      ...(found.stale && { interrupted: true }),
      recorded_minutes: minutes(m.durationMs),
      added_by: m.createdBy?.name ?? null,
      you_added_it: isOwner,
      ...(isOwner && { last_sent_at: m.sentAt }),
      attendees: found.userIds.map(person),
      guest_emails: found.emails,
      ...(ready &&
        notes && {
          notes: tooLong ? null : notes,
          // To the millisecond, for save_meeting_report to compare.
          version: m.updatedAt.toISOString(),
        }),
      ...(ready &&
        !report &&
        m.file && {
          pdf: {
            filename: m.file.filename,
            url: siteUrl(`/api/meeting-notes/${meeting}/pdf`),
          },
        }),
      ...(ready && {
        unreadable_parts: found.unreadable,
        todos: found.todos.map((t) => ({
          id: t.id,
          title: t.title,
          due: t.due,
          owner: person(t.suggestedUserId),
          owner_as_heard: t.ownerName,
          assigned_to: t.delegated?.name ?? null,
        })),
        you_may_assign_to:
          (await facts.manages()) === "all"
            ? "anyone on the team"
            : found.assignable.map(({ id, name }) => ({ id, name })),
      }),
      transcript_characters:
        m.status === "RECORDING" ? 0 : found.transcript.length,
    },
    tooLong
      ? "The notes are too long to send here. The person can read them at the url."
      : m.status === "RECORDING"
        ? "Recording happens in the browser: the person opens the url and presses record there."
        : undefined,
  );
}

const attendeeIds = z.array(id("Somebody's id.")).max(MAX_ATTENDEES);
const guestEmails = z.array(
  z.string().trim().min(3).max(254).describe("An email address."),
);

const createMeeting = defineTool({
  name: "create_meeting_note",
  title: "Start a meeting",
  description:
    "Adds a meeting. With notes, English notes and to-dos are written from the text by AI, usually within a minute. With upload_id, the PDF is shown as it is. With neither, it waits for the person to record it in the browser at the url returned. The person is on the attendee list unless include_me is false. Attendees can read it once the notes are ready; nobody is told or emailed yet. At most 10 meetings in 24 hours.",
  group: "meetings",
  kind: "write",
  // The text goes to the service that writes the notes.
  openWorld: true,
  input: z
    .object({
      title: z
        .string()
        .trim()
        .max(120)
        .optional()
        .describe(
          "Left out, the notes suggest one, or the PDF's name is used.",
        ),
      attendee_ids: attendeeIds
        .default([])
        .describe("People on the team who were there, by id from list_people."),
      guest_emails: guestEmails
        .default([])
        .describe("Up to 25 guests from outside, by email."),
      include_me: z
        .boolean()
        .default(true)
        .describe("Whether the signed-in person was there too."),
      notes: z
        .string()
        .trim()
        .min(1)
        .max(200_000)
        .optional()
        .describe(
          "Their own notes or a transcript, in any language. Not together with upload_id.",
        ),
      upload_id: id(
        "The notes as a PDF: from create_upload_link, purpose meeting_pdf. Not together with notes.",
      ).optional(),
    })
    .strict(),
  available: everyone,
  run: async ({ user }, given) => {
    const { notes, upload_id } = given;
    if (notes !== undefined && upload_id !== undefined)
      return refused("Send notes or upload_id, not both.");
    // Somebody without a name isn't on the website's list of people either.
    const me = given.include_me && user.name ? [user.id] : [];
    const list = await pickAttendees(
      [...me, ...given.attendee_ids],
      given.guest_emails,
      me,
    );
    if (list.refusal) return list.refusal;
    const create = async (
      more: { notes?: string; pdf?: File; pdfName?: string },
      worked: string,
    ) => {
      const made = await createMeetingNote({
        title: given.title ?? "",
        userIds: list.userIds,
        emails: list.emails,
        ...more,
      });
      if (!made.ok) return refused(made.error);
      return done(worked, { meeting_id: made.id, url: pageOfMeeting(made.id) });
    };
    if (upload_id !== undefined)
      return withUpload(user.id, upload_id, "meeting_pdf", (file) =>
        create(
          { pdf: file, pdfName: file.name },
          "The meeting is there, with the PDF as its notes.",
        ),
      );
    if (notes !== undefined)
      return create(
        { notes },
        openRouterConfigured()
          ? "The notes are being written. The person is notified when they are ready, and get_meeting shows them."
          : `The text is saved. ${NO_AI}`,
      );
    return create(
      {},
      "The meeting is ready to be recorded. The person opens the url and presses record there.",
    );
  },
});

const endRecording = defineTool({
  name: "end_meeting_recording",
  title: "End a recording",
  description:
    "Ends a meeting that is still being recorded and has its notes written by AI from what was saved so far. Only for whoever is recording it. Nothing more can be recorded afterwards, and up to the last four minutes are lost if a browser is still recording: pressing End there keeps them.",
  group: "meetings",
  kind: "destructive",
  openWorld: true,
  input: z.object({ meeting_id: meetingId }).strict(),
  available: everyone,
  run: async ({ user }, { meeting_id }) => {
    const { refusal } = await openMeeting(user.id, meeting_id, { owner: true });
    return (
      refusal ??
      fromActionState(
        await endMeetingNote(meeting_id),
        "The recording is over and the notes are being written. The person is notified when they are ready.",
      )
    );
  },
});

const retryNotes = defineTool({
  name: "retry_meeting_note",
  title: "Try writing the notes again",
  description:
    "Starts the writing of a meeting's notes again after it failed, or was interrupted for over 10 minutes. It goes on from what was already transcribed. Only for whoever added the meeting.",
  group: "meetings",
  kind: "write",
  openWorld: true,
  input: z.object({ meeting_id: meetingId }).strict(),
  available: everyone,
  run: async ({ user }, { meeting_id }) => {
    const { refusal } = await openMeeting(user.id, meeting_id, { owner: true });
    return (
      refusal ??
      fromActionState(
        await retryMeetingNote(meeting_id),
        "The notes are being written again. The person is notified when they are ready.",
      )
    );
  },
});

const regenerateNotes = defineTool({
  name: "regenerate_meeting_notes",
  title: "Rewrite a meeting's notes",
  description:
    "Has AI write a meeting's notes again from its transcript. Every edit made by hand and every to-do not yet assigned is replaced, and can't be brought back. Not for notes that are a PDF. Only for whoever added the meeting.",
  group: "meetings",
  kind: "destructive",
  openWorld: true,
  input: z.object({ meeting_id: meetingId }).strict(),
  available: everyone,
  run: async ({ user }, { meeting_id }) => {
    const { refusal } = await openMeeting(user.id, meeting_id, {
      owner: true,
      ready: true,
    });
    return (
      refusal ??
      fromActionState(
        await regenerateMeetingNotes(meeting_id),
        "The notes are being written again. The person is notified when they are ready.",
      )
    );
  },
});

const renameMeeting = defineTool({
  name: "rename_meeting",
  title: "Rename a meeting",
  description:
    "Changes a meeting's title for everyone in it. Anyone in the meeting may, once the notes are ready. Nobody is told.",
  group: "meetings",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      meeting_id: meetingId,
      title: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .nullable()
        .describe("null goes back to the title the notes or the PDF suggest."),
    })
    .strict(),
  available: everyone,
  run: async ({ user }, { meeting_id, title }) => {
    const { refusal, meeting } = await openMeeting(user.id, meeting_id, {
      ready: true,
    });
    if (refusal) return refusal;
    return fromActionState(
      await renameMeetingNote(meeting_id, title ?? ""),
      async () => {
        const now = (await openMeeting(user.id, meeting_id)).meeting?.title;
        return done(
          title
            ? `Renamed “${meeting.title}” to “${now}”.`
            : `“${meeting.title}” is called “${now}” again, as its notes suggest.`,
        );
      },
    );
  },
});

const setAttendees = defineTool({
  name: "set_meeting_attendees",
  title: "Change who was in a meeting",
  description:
    "Replaces a meeting's attendee list. The list decides who can read and edit the notes and who they are emailed to: somebody taken off loses the meeting at once. Send the whole list, not only the new names; a list left out stays as it is. Only for whoever added the meeting. Nobody is told.",
  group: "meetings",
  kind: "destructive",
  idempotent: true,
  input: z
    .object({
      meeting_id: meetingId,
      attendee_ids: attendeeIds
        .optional()
        .describe(
          "Everyone from the team, by id: those in get_meeting who stay, and new ones from list_people. [] for nobody.",
        ),
      guest_emails: guestEmails
        .optional()
        .describe(
          "Every guest from outside, by email, at most 25. [] for none.",
        ),
    })
    .strict(),
  available: everyone,
  run: async ({ user }, { meeting_id, attendee_ids, guest_emails }) => {
    const { refusal, meeting } = await openMeeting(user.id, meeting_id, {
      owner: true,
    });
    if (refusal) return refusal;
    if (!attendee_ids && !guest_emails)
      return refused("Send attendee_ids, guest_emails or both.");
    const before = await attendeesOf(meeting_id);
    const now = before.people.map((p) => p.id);
    const list = await pickAttendees(
      attendee_ids ?? now,
      guest_emails ?? before.guests,
      now,
    );
    if (list.refusal) return list.refusal;
    return fromActionState(
      await setMeetingAttendees(meeting_id, list.userIds, list.emails),
      async () => {
        const after = await attendeesOf(meeting_id);
        const names = (one: typeof after) => [
          ...one.people.map((p) => p.name ?? p.email ?? "Unknown"),
          ...one.guests,
        ];
        const [was, is] = [names(before), names(after)];
        return done(`Saved the attendees of “${meeting.title}”.`, {
          attendees: is,
          added: is.filter((name) => !was.includes(name)),
          taken_off: was.filter((name) => !is.includes(name)),
        });
      },
    );
  },
});

const replacePdf = defineTool({
  name: "replace_meeting_pdf",
  title: "Replace a meeting's PDF",
  description:
    "Puts another PDF in place of the one that is a meeting's notes. The old file is not kept. Anyone in the meeting may. Nobody is told.",
  group: "meetings",
  kind: "destructive",
  input: z
    .object({
      meeting_id: meetingId,
      upload_id: id(
        "The new file: from create_upload_link, purpose meeting_pdf.",
      ),
    })
    .strict(),
  available: everyone,
  run: async ({ user }, { meeting_id, upload_id }) => {
    const { refusal, meeting } = await openMeeting(user.id, meeting_id, {
      ready: true,
    });
    if (refusal) return refusal;
    if (!meeting.isPdf) return refused("This meeting has no PDF to replace.");
    return withUpload(user.id, upload_id, "meeting_pdf", async (file) =>
      fromActionState(
        await replaceMeetingPdf(meeting_id, file, file.name),
        `“${meeting.filename}” was replaced with “${file.name}”.`,
      ),
    );
  },
});

const point = z.string().trim().min(1).max(600);
const points = z.array(point.describe("One point.")).max(60);

/** The sections by the names they have here, and in the report. */
const SECTIONS = [
  ["summary", "summary"],
  ["topics", "topics"],
  ["decisions", "decisions"],
  ["takeaways", "takeaways"],
  ["open_questions", "openQuestions"],
] as const;
/** The old text goes out twice, as words and as data. */
const OLD_NOTES_CHARS = 15_000;

const saveReport = defineTool({
  name: "save_meeting_report",
  title: "Edit a meeting's notes",
  description:
    "Saves edits to a meeting's written notes, for everyone in it. Anyone in the meeting may. A section left out stays as it is; one that is sent replaces that whole section, so send its old points too. It is refused if somebody else changed the notes since version. Not for notes that are a PDF. Nobody is told; rename_meeting changes the title.",
  group: "meetings",
  // It is everybody's text, and the website keeps no older one.
  kind: "destructive",
  input: z
    .object({
      meeting_id: meetingId,
      version: z
        .string()
        .refine((value) => !Number.isNaN(Date.parse(value)), "Not a version.")
        .describe("version from get_meeting, read just before."),
      summary: z
        .string()
        .trim()
        .max(2000)
        .optional()
        .describe("What the meeting covered, up to 2,000 characters."),
      topics: z
        .array(
          z
            .object({
              title: z.string().trim().max(200).describe("The topic."),
              points: points.describe("What was said on it."),
            })
            .strict(),
        )
        .max(40)
        .optional()
        .describe("The discussion, in order."),
      decisions: points.optional().describe("What was decided. [] for none."),
      takeaways: points.optional().describe("What to remember. [] for none."),
      open_questions: points
        .optional()
        .describe("What is still open. [] for none."),
    })
    .strict(),
  available: everyone,
  run: async ({ user }, { meeting_id, version, open_questions, ...given }) => {
    const { refusal, meeting } = await openMeeting(user.id, meeting_id, {
      ready: true,
    });
    if (refusal) return refusal;
    const { report, updatedAt } = meeting;
    // The action would take notes for a PDF, and the page would then show them in its place.
    if (!report)
      return refused("These notes are a PDF. replace_meeting_pdf changes it.");
    const sections = Object.fromEntries(
      Object.entries({ ...given, openQuestions: open_questions }).filter(
        ([, value]) => value !== undefined,
      ),
    );
    if (Object.keys(sections).length === 0)
      return refused("Say what to change: at least one section.");
    if (new Date(version).getTime() !== updatedAt.getTime())
      return refused(
        "Someone changed these notes since that version. Read them again with get_meeting, then send the change with the new version.",
        "version",
      );
    return fromActionState(
      await saveMeetingReport(meeting_id, { ...report, ...sections }, version),
      async () => {
        const saved = await openMeeting(user.id, meeting_id);
        const now = saved.meeting?.report;
        const replaced = SECTIONS.filter(
          ([, key]) =>
            now && JSON.stringify(report[key]) !== JSON.stringify(now[key]),
        );
        const was = Object.fromEntries(
          replaced.map(([name, key]) => [name, report[key]]),
        );
        const fits = JSON.stringify(was).length <= OLD_NOTES_CHARS;
        return done(
          replaced.length === 0
            ? `The notes of “${meeting.title}” are the same as before.`
            : `Saved the notes of “${meeting.title}”. Changed: ${replaced.map(([name]) => name).join(", ")}. ${
                fits
                  ? "What stood there is under replaced, and is kept nowhere else."
                  : "What stood there is too long to repeat, and is kept nowhere."
              }`,
          {
            meeting_id,
            version: saved.meeting?.updatedAt.toISOString(),
            ...(replaced.length > 0 && fits ? { replaced: was } : {}),
          },
        );
      },
    );
  },
});

/** What the action says when a mail failed. */
const SOME_FAILED = "Some emails didn't go out. Try sending again.";

const sendNotes = defineTool({
  name: "send_meeting_notes",
  title: "Email a meeting's notes",
  description:
    "Emails the notes and to-dos, or the PDF, to every attendee and guest on the list, outsiders included, and notifies the ones on FreshWeek. It can't be called back: read the list with get_meeting and confirm it with the person first. Only for whoever added the meeting, once in 30 minutes. A PDF to a long list takes up to half a minute. If some mails fail, sending again reaches everybody again.",
  group: "meetings",
  keywords: "email summary share",
  kind: "destructive",
  openWorld: true,
  input: z.object({ meeting_id: meetingId }).strict(),
  available: everyone,
  run: async ({ user }, { meeting_id }) => {
    const { refusal, meeting } = await openMeeting(user.id, meeting_id, {
      owner: true,
      ready: true,
    });
    if (refusal) return refusal;
    const { people, guests } = await attendeesOf(meeting_id);
    const members = people.filter((p) => p.email).map((p) => p.name ?? p.email);
    const recipients = [...members, ...guests];
    const sent = await sendMeetingNotes(meeting_id);
    // Some did go out, and which ones is not known. Without the mark, or in the
    // action's own words, an app would call this nothing and send it to everybody
    // once more.
    if (!sent.ok && sent.error === SOME_FAILED)
      return unsure(
        "Some of the emails didn't go out, and it isn't known which. The others have arrived. Sending again mails everybody on the list again, guests included, so ask the person first.",
      );
    const count = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
    return fromActionState(sent, () =>
      emailIsOn()
        ? done(
            `Sent to ${count(recipients.length)}${meeting.isPdf ? ", with the PDF attached" : ""}.`,
            { recipients },
          )
        : done(
            `Email is switched off on this server, so nobody was emailed. ${
              members.length > 0
                ? `${count(members.length)} on FreshWeek got a notification there.`
                : ""
            }${guests.length > 0 ? ` The guests from outside heard nothing: ${guests.join(", ")}.` : ""}`,
            { recipients: [], notified: members },
          ),
    );
  },
});

const deleteMeeting = defineTool({
  name: "delete_meeting",
  title: "Delete a meeting",
  description:
    "Deletes a meeting for everyone in it, for good: its notes or PDF, transcript, attendee list and to-dos. Tasks already assigned from it stay. Only for whoever added it, once its notes are ready. Nobody is told.",
  group: "meetings",
  kind: "destructive",
  input: z.object({ meeting_id: meetingId }).strict(),
  available: everyone,
  run: async ({ user }, { meeting_id }) => {
    const { refusal, meeting } = await openMeeting(user.id, meeting_id, {
      owner: true,
      // The page has no Delete before that.
      ready: true,
    });
    if (refusal) return refusal;
    const [{ people, guests }, todos] = await Promise.all([
      attendeesOf(meeting_id),
      prisma.meetingNoteTodo.count({ where: { meetingNoteId: meeting_id } }),
    ]);
    const listed = people.length + guests.length;
    return fromActionState(
      await deleteMeetingNote(meeting_id),
      `Deleted “${meeting.title}” for good: its ${meeting.isPdf ? "PDF" : "notes and transcript"}, ${todos} ${todos === 1 ? "to-do" : "to-dos"} and a list of ${listed} ${listed === 1 ? "attendee" : "attendees"}. Nobody was told.`,
    );
  },
});

export const meetings: AnyTool[] = [
  listMeetings,
  getMeeting,
  createMeeting,
  endRecording,
  retryNotes,
  regenerateNotes,
  renameMeeting,
  setAttendees,
  replacePdf,
  saveReport,
  ...todoTools,
  sendNotes,
  deleteMeeting,
];
