import { beforeEach, describe, expect, it, vi } from "vitest";

import { forgetHits } from "@/lib/mcp/limits";
import { NOT_YOURS } from "@/lib/mcp/run";
import { TOOLS } from "@/lib/mcp/tools";
import { OWNER_ONLY } from "@/lib/mcp/tools/meetings/open";
import { keepUpload } from "@/lib/mcp/uploads";
import { WRITTEN_NOTES } from "@/lib/meetingNotes";
import { prisma } from "@/lib/prisma";
import { aPerson, anEmail, callTool, wordsOf } from "@/test/mcp";
import type { Prisma, User } from "@/generated/prisma/client";

const outside = vi.hoisted(() => ({
  /** What `after()` was given: a test runs it, or doesn't. */
  jobs: [] as (() => Promise<void>)[],
  mails: [] as { to: string; text: string; attachments?: unknown[] }[],
  mailWorks: true,
  answer: {} as object,
}));

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (job: () => Promise<void>) => outside.jobs.push(job),
}));
vi.mock("@/lib/openrouter", async (original) => ({
  ...(await original<typeof import("@/lib/openrouter")>()),
  openRouterConfigured: () => true,
  chatJson: async () => outside.answer,
}));
vi.mock("@/lib/email", () => ({
  sendEmail: async (mail: (typeof outside.mails)[number]) => {
    outside.mails.push(mail);
    return outside.mailWorks;
  },
  sendEmails: async (mails: typeof outside.mails) => {
    outside.mails.push(...mails);
    return outside.mailWorks;
  },
}));

const REPORT = {
  title: "Suggested title",
  summary: "We talked.",
  topics: [{ title: "Budget", points: ["It is small."] }],
  decisions: ["Keep it."],
  takeaways: ["Ask earlier."],
  openQuestions: ["How much?"],
};
const PDF = Buffer.from("%PDF-1.4\n%%EOF");

beforeEach(() => {
  forgetHits();
  vi.stubEnv("ADMIN_EMAILS", "");
  // Set, as where mail goes out. Nothing does: lib/email is the one above.
  vi.stubEnv("RESEND_API_KEY", "test");
  outside.jobs.length = 0;
  outside.mails.length = 0;
  outside.mailWorks = true;
  outside.answer = { ...REPORT, todos: [] };
});

/** A meeting with written notes, unless `more` says otherwise. */
const aMeeting = (
  owner: User,
  {
    attendees = [],
    guests = [],
    ...more
  }: Partial<Prisma.MeetingNoteUncheckedCreateInput> & {
    attendees?: User[];
    guests?: string[];
  } = {},
) =>
  prisma.meetingNote.create({
    data: {
      createdById: owner.id,
      title: "Sync",
      status: "READY",
      report: REPORT,
      pieces: {
        create: {
          seq: 0,
          mimeType: WRITTEN_NOTES,
          durationMs: 0,
          transcript: "What was said.",
        },
      },
      ...more,
      attendees: {
        create: [
          ...attendees.map((one) => ({ userId: one.id })),
          ...guests.map((email) => ({ email })),
        ],
      },
    },
  });

const aPdfMeeting = (
  owner: User,
  more: { attendees?: User[]; guests?: string[] } = {},
) =>
  aMeeting(owner, {
    ...more,
    title: null,
    report: undefined,
    pieces: undefined,
    file: {
      create: { filename: "minutes.pdf", bytes: PDF, size: PDF.length },
    },
  });

const aTodo = (
  meetingNoteId: string,
  more: Partial<Prisma.MeetingNoteTodoUncheckedCreateInput> = {},
) =>
  prisma.meetingNoteTodo.create({
    data: { meetingNoteId, position: 0, title: "Call the bank", ...more },
  });

const anAdmin = async () => {
  const email = anEmail();
  vi.stubEnv("ADMIN_EMAILS", email);
  return aPerson({ email });
};

async function droppedPdf(user: User, label = "New notes") {
  const { upload_id } = (
    await callTool(user, "create_upload_link", {
      purpose: "meeting_pdf",
      label,
    })
  ).structuredContent as { upload_id: string };
  await keepUpload(user.id, upload_id, new Blob([PDF]));
  return upload_id;
}

const rowOf = (id: string) =>
  prisma.meetingNote.findUniqueOrThrow({
    where: { id },
    include: {
      attendees: true,
      todos: { orderBy: { position: "asc" } },
      file: true,
    },
  });
const told = (user: User) =>
  prisma.notification.findMany({ where: { userId: user.id } });

describe("whose a meeting is", () => {
  const MEETING_TOOLS: Record<string, object> = {
    get_meeting: {},
    end_meeting_recording: {},
    retry_meeting_note: {},
    regenerate_meeting_notes: {},
    rename_meeting: { title: "Mine now" },
    set_meeting_attendees: { attendee_ids: [] },
    replace_meeting_pdf: { upload_id: "none" },
    save_meeting_report: { version: "2026-01-01T00:00:00.000Z", summary: "x" },
    add_meeting_todo: { title: "Mine" },
    send_meeting_notes: {},
    delete_meeting: {},
  };
  const TODO_TOOLS: Record<string, object> = {
    update_meeting_todo: { title: "Mine" },
    delegate_meeting_todo: {},
    delete_meeting_todo: {},
  };

  it("covers every tool of the group that takes an id", () => {
    expect(
      TOOLS.filter((tool) => tool.group === "meetings")
        .map((tool) => tool.name)
        .sort(),
    ).toEqual(
      [
        "list_meetings",
        "create_meeting_note",
        ...Object.keys(MEETING_TOOLS),
        ...Object.keys(TODO_TOOLS),
      ].sort(),
    );
  });

  it("is nothing to an admin or a lead who wasn't in it, in the words for no meeting at all", async () => {
    const owner = await aPerson();
    const admin = await anAdmin();
    // The owner's own lead is a stranger too.
    const seat = await prisma.departmentMembership.findFirstOrThrow({
      where: { userId: owner.id },
    });
    const lead = await aPerson({
      role: "LEAD",
      departmentId: seat.departmentId,
    });
    const meeting = await aMeeting(owner, {
      title: "Private talk",
      attendees: [owner],
    });
    const todo = await aTodo(meeting.id, { suggestedUserId: owner.id });
    const before = await rowOf(meeting.id);

    for (const stranger of [admin, lead]) {
      expect(wordsOf(await callTool(stranger, "list_meetings"))).not.toContain(
        "Private talk",
      );
      for (const [tools, field, real] of [
        [MEETING_TOOLS, "meeting_id", meeting.id],
        [TODO_TOOLS, "todo_id", todo.id],
      ] as const) {
        for (const [name, args] of Object.entries(tools)) {
          forgetHits();
          const theirs = await callTool(stranger, name, {
            ...args,
            [field]: real,
          });
          expect([name, theirs.isError]).toEqual([name, true]);
          expect(wordsOf(theirs)).toContain("nothing with that id");
          expect(
            wordsOf(
              await callTool(stranger, name, { ...args, [field]: "none" }),
            ),
          ).toBe(wordsOf(theirs));
        }
      }
    }
    expect(await rowOf(meeting.id)).toEqual(before);
    expect(outside.mails).toEqual([]);
    expect(outside.jobs).toEqual([]);
  });

  it("opens to an attendee once it is written, but isn't theirs to run", async () => {
    const [owner, guest] = [await aPerson(), await aPerson()];
    const meeting = await aMeeting(owner, {
      attendees: [guest],
      status: "PROCESSING",
    });
    const read = () =>
      callTool(guest, "get_meeting", { meeting_id: meeting.id });
    expect(wordsOf(await read())).toContain("nothing with that id");
    expect(
      (await callTool(guest, "list_meetings")).structuredContent,
    ).toMatchObject({ meetings: [], total: 0 });

    await prisma.meetingNote.update({
      where: { id: meeting.id },
      data: { status: "READY", sentAt: new Date() },
    });
    const answer = (await read()).structuredContent!;
    expect(answer).toMatchObject({ you_added_it: false, status: "ready" });
    expect(answer).not.toHaveProperty("last_sent_at");
    const [listed] = (await callTool(guest, "list_meetings")).structuredContent!
      .meetings as object[];
    expect(listed).toMatchObject({ id: meeting.id, you_added_it: false });
    expect(listed).not.toHaveProperty("status");

    for (const name of [
      "end_meeting_recording",
      "retry_meeting_note",
      "regenerate_meeting_notes",
      "set_meeting_attendees",
      "send_meeting_notes",
      "delete_meeting",
    ]) {
      const args = { ...MEETING_TOOLS[name], meeting_id: meeting.id };
      expect([name, wordsOf(await callTool(guest, name, args))]).toEqual([
        name,
        OWNER_ONLY,
      ]);
    }
    expect(outside.mails).toEqual([]);
  });
});

describe("list_meetings", () => {
  it("says where the person's own stand, and finds one by the title shown", async () => {
    const m = await aPerson();
    await aMeeting(m, { createdAt: new Date("2026-01-01") });
    await aMeeting(m, {
      title: null,
      sentAt: new Date(),
      createdAt: new Date("2026-01-02"),
    });
    await aMeeting(m, {
      title: null,
      report: undefined,
      status: "RECORDING",
      durationMs: 125_000,
      createdAt: new Date("2026-01-03"),
    });
    const list = async (args: object) =>
      (await callTool(m, "list_meetings", args)).structuredContent!;
    expect(await list({})).toMatchObject({
      total: 3,
      meetings: [
        {
          title: "Untitled meeting",
          status: "recording",
          recorded_minutes: 2,
        },
        { title: "Suggested title", status: "sent" },
        { title: "Sync", status: "not_sent_yet" },
      ],
    });
    expect(await list({ query: "suggested" })).toMatchObject({ total: 1 });
    expect(await list({ limit: 2 })).toMatchObject({ next_offset: 2 });
  });
});

describe("get_meeting", () => {
  it("gives the notes, the to-dos and whom they can go to", async () => {
    const lead = await aPerson({ role: "LEAD", name: "The Lead" });
    const seat = await prisma.departmentMembership.findFirstOrThrow({
      where: { userId: lead.id },
    });
    const member = await aPerson({
      name: "A Member",
      departmentId: seat.departmentId,
    });
    const meeting = await aMeeting(lead, {
      attendees: [lead, member],
      guests: ["guest@example.com"],
    });
    const todo = await aTodo(meeting.id, {
      suggestedUserId: member.id,
      due: new Date("2026-05-04"),
    });
    const read = async (user: User) =>
      (await callTool(user, "get_meeting", { meeting_id: meeting.id }))
        .structuredContent!;
    const { summary, topics, decisions, takeaways, openQuestions } = REPORT;
    expect(await read(lead)).toMatchObject({
      title: "Sync",
      status: "ready",
      added_by: "The Lead",
      guest_emails: ["guest@example.com"],
      notes: {
        summary,
        topics,
        decisions,
        takeaways,
        open_questions: openQuestions,
      },
      version: meeting.updatedAt.toISOString(),
      todos: [
        {
          id: todo.id,
          due: "2026-05-04",
          owner: { id: member.id, name: "A Member" },
          assigned_to: null,
        },
      ],
      you_may_assign_to: [{ id: member.id, name: "A Member" }],
      transcript_characters: 14,
    });
    expect((await read(member)).you_may_assign_to).toEqual([]);
    // The transcript is asked for on its own, and addresses of the team aren't given.
    const words = JSON.stringify(await read(member));
    expect(words).not.toContain("What was said.");
    expect(words).not.toContain(lead.email);
  });

  it("points at the PDF, and at the page to record on", async () => {
    const m = await aPerson();
    const pdf = await aPdfMeeting(m);
    const read = async (meeting_id: string) =>
      (await callTool(m, "get_meeting", { meeting_id })).structuredContent!;
    expect(await read(pdf.id)).toMatchObject({
      title: "minutes",
      pdf: {
        filename: "minutes.pdf",
        url: expect.stringContaining(`/api/meeting-notes/${pdf.id}/pdf`),
      },
    });
    const live = await aMeeting(m, { status: "RECORDING", report: undefined });
    const answer = await callTool(m, "get_meeting", { meeting_id: live.id });
    expect(wordsOf(answer)).toContain("presses record");
    expect(answer.structuredContent).toMatchObject({
      status: "recording",
      transcript_characters: 0,
    });
    expect(answer.structuredContent).not.toHaveProperty("todos");
    expect(
      (
        await callTool(m, "get_meeting", {
          meeting_id: live.id,
          part: "transcript",
        })
      ).isError,
    ).toBe(true);
  });

  it("gives a long transcript in parts that add up to all of it", async () => {
    const m = await aPerson();
    // Line breaks and quotes take twice their length in the answer.
    const transcript = `start ${'"\n'.repeat(18_000)} end`;
    const meeting = await aMeeting(m, {
      pieces: {
        create: {
          seq: 0,
          mimeType: "audio/webm",
          durationMs: 60_000,
          transcript,
        },
      },
    });
    let [text, offset] = ["", 0 as number | null];
    while (offset !== null) {
      const answer = await callTool(m, "get_meeting", {
        meeting_id: meeting.id,
        part: "transcript",
        offset,
      });
      expect(answer.isError).toBeFalsy();
      const first = answer.content[0] as { text: string };
      const part = JSON.parse(first.text);
      text += part.text;
      offset = part.next_offset;
    }
    expect(text).toBe(transcript);
  });

  it("still gives the rest when the notes are too long to send", async () => {
    const m = await aPerson();
    const points = Array.from({ length: 60 }, () => "x".repeat(590));
    const meeting = await aMeeting(m, {
      report: { ...REPORT, decisions: points },
    });
    const answer = await callTool(m, "get_meeting", { meeting_id: meeting.id });
    expect(wordsOf(answer)).toContain("too long to send here");
    expect(answer.structuredContent).toMatchObject({
      notes: null,
      title: "Sync",
    });
  });
});

describe("create_meeting_note", () => {
  const make = async (user: User, args: object) => {
    const result = await callTool(user, "create_meeting_note", args);
    return { result, id: result.structuredContent?.meeting_id as string };
  };

  it("starts one to record, with the person on the list and teammates as themselves", async () => {
    const [m, mate] = [await aPerson(), await aPerson()];
    const { result, id } = await make(m, {
      title: "Weekly",
      guest_emails: [mate.email!.toUpperCase(), "guest@example.com"],
    });
    expect(result.structuredContent!.url).toContain(`/meetings/${id}`);
    const row = await rowOf(id);
    expect(row).toMatchObject({ title: "Weekly", status: "RECORDING" });
    expect(new Set(row.attendees.map((a) => a.userId ?? a.email))).toEqual(
      new Set([m.id, mate.id, "guest@example.com"]),
    );
    expect(await told(mate)).toEqual([]);

    const without = await make(m, { include_me: false });
    expect((await rowOf(without.id)).attendees).toEqual([]);
  });

  it("has notes written from text, and says when they are there", async () => {
    const m = await aPerson({ name: "Aziza Test" });
    outside.answer = {
      ...REPORT,
      todos: [{ task: "Send the plan", owner: "Aziza", due: "2026-05-04" }],
    };
    const { id } = await make(m, { notes: "Aziza sends the plan." });
    expect((await rowOf(id)).status).toBe("PROCESSING");
    expect(outside.jobs).toHaveLength(1);
    await outside.jobs[0]();
    expect(
      (await callTool(m, "get_meeting", { meeting_id: id })).structuredContent,
    ).toMatchObject({
      title: "Suggested title",
      status: "ready",
      todos: [{ title: "Send the plan", owner: { id: m.id } }],
    });
    expect(await told(m)).toHaveLength(1);
  });

  it("takes a PDF as the notes, and gives the file back when the meeting is refused", async () => {
    const m = await aPerson();
    const upload_id = await droppedPdf(m, "Board minutes");
    const bad = await make(m, { upload_id, guest_emails: ["not an address"] });
    expect(wordsOf(bad.result)).toContain("isn't a valid email address");
    const { id } = await make(m, { upload_id });
    expect(await rowOf(id)).toMatchObject({
      status: "READY",
      title: "Board minutes",
      file: { filename: "Board minutes.pdf" },
    });
    expect(outside.jobs).toEqual([]);
  });

  it("refuses text and a PDF together, and somebody who isn't on the team", async () => {
    const m = await aPerson();
    const waiting = await prisma.user.create({
      data: { email: anEmail(), name: "Not Approved" },
    });
    const both = await make(m, { notes: "x", upload_id: "y" });
    expect(wordsOf(both.result)).toContain("not both");
    for (const attendee of [waiting.id, "none"]) {
      const { result } = await make(m, { attendee_ids: [attendee] });
      expect(wordsOf(result)).toContain("nothing with that id");
    }
    expect(await prisma.meetingNote.count()).toBe(0);
  });
});

describe("the writing of the notes", () => {
  it("ends a recording that has something in it, once", async () => {
    const m = await aPerson();
    const empty = await aMeeting(m, {
      status: "RECORDING",
      report: undefined,
      pieces: undefined,
    });
    const end = (meeting_id: string, more = {}) =>
      callTool(m, "end_meeting_recording", { meeting_id, ...more });
    expect(wordsOf(await end(empty.id))).toBe("Nothing was recorded yet.");
    const live = await aMeeting(m, { status: "RECORDING", report: undefined });
    expect((await end(live.id)).isError).toBeFalsy();
    expect((await rowOf(live.id)).status).toBe("PROCESSING");
    expect(wordsOf(await end(live.id, { allow_repeat: true }))).toBe(
      "This meeting has already ended.",
    );
    expect(outside.jobs).toHaveLength(1);
  });

  it("tries again after a failure, and not while it is being done", async () => {
    const m = await aPerson();
    const failed = await aMeeting(m, { status: "FAILED", error: "No luck." });
    expect(
      (await callTool(m, "get_meeting", { meeting_id: failed.id }))
        .structuredContent,
    ).toMatchObject({ status: "needs_a_retry", problem: "No luck." });
    const retry = (meeting_id: string) =>
      callTool(m, "retry_meeting_note", { meeting_id });
    expect((await retry(failed.id)).isError).toBeFalsy();
    expect(outside.jobs).toHaveLength(1);
    const working = await aMeeting(m, { status: "PROCESSING" });
    expect(wordsOf(await retry(working.id))).toBe(
      "It's already being worked on.",
    );
  });

  it("rewrites from the transcript, and never a PDF", async () => {
    const m = await aPerson();
    const meeting = await aMeeting(m);
    await aTodo(meeting.id);
    const rewrite = (meeting_id: string) =>
      callTool(m, "regenerate_meeting_notes", { meeting_id });
    expect((await rewrite(meeting.id)).isError).toBeFalsy();
    outside.answer = { ...REPORT, summary: "Again.", todos: [] };
    await outside.jobs[0]();
    expect(await rowOf(meeting.id)).toMatchObject({
      report: { summary: "Again." },
      todos: [],
    });
    const pdf = await aPdfMeeting(m);
    expect(wordsOf(await rewrite(pdf.id))).toContain("nothing to rewrite");
  });
});

describe("editing a meeting", () => {
  it("renames it, and null brings the suggested title back", async () => {
    const [owner, guest] = [await aPerson(), await aPerson()];
    const meeting = await aMeeting(owner, { attendees: [guest] });
    const rename = (title: string | null) =>
      callTool(guest, "rename_meeting", { meeting_id: meeting.id, title });
    expect(wordsOf(await rename("Budget"))).toBe("Renamed “Sync” to “Budget”.");
    expect((await rowOf(meeting.id)).title).toBe("Budget");
    expect(wordsOf(await rename(null))).toContain(
      "“Budget” is called “Suggested title” again",
    );
    expect((await rowOf(meeting.id)).title).toBeNull();
    // The page has nothing to rename with before the notes are there.
    const live = await aMeeting(owner, { status: "RECORDING" });
    expect(
      (
        await callTool(owner, "rename_meeting", {
          meeting_id: live.id,
          title: "x",
        })
      ).isError,
    ).toBe(true);
  });

  it("keeps the half of the attendee list that isn't sent", async () => {
    const [owner, one, two] = [
      await aPerson(),
      await aPerson({ name: "One" }),
      await aPerson({ name: "Two" }),
    ];
    const meeting = await aMeeting(owner, {
      attendees: [one],
      guests: ["guest@example.com"],
    });
    const set = (args: object) =>
      callTool(owner, "set_meeting_attendees", {
        meeting_id: meeting.id,
        ...args,
      });
    const list = async () =>
      (await rowOf(meeting.id)).attendees
        .map((a) => a.userId ?? a.email)
        .sort();
    expect((await set({ attendee_ids: [two.id] })).structuredContent).toEqual(
      expect.objectContaining({ added: ["Two"], taken_off: ["One"] }),
    );
    expect(await list()).toEqual([two.id, "guest@example.com"].sort());
    expect(
      wordsOf(await callTool(one, "get_meeting", { meeting_id: meeting.id })),
    ).toContain("nothing with that id");
    // Somebody who has left the team since stays when the guests change.
    await prisma.user.update({
      where: { id: two.id },
      data: { approvedAt: null },
    });
    await set({ guest_emails: [] });
    expect(await list()).toEqual([two.id]);
    expect((await set({})).isError).toBe(true);
    expect((await set({ attendee_ids: ["none"] })).isError).toBe(true);
    expect(await list()).toEqual([two.id]);
  });

  it("replaces a PDF, and only where there is one", async () => {
    const [owner, guest] = [await aPerson(), await aPerson()];
    const pdf = await aPdfMeeting(owner, { attendees: [guest] });
    const written = await aMeeting(owner, { attendees: [guest] });
    const upload_id = await droppedPdf(guest, "Corrected");
    const replace = (meeting_id: string) =>
      callTool(guest, "replace_meeting_pdf", { meeting_id, upload_id });
    expect(wordsOf(await replace(written.id))).toBe(
      "This meeting has no PDF to replace.",
    );
    expect(wordsOf(await replace(pdf.id))).toMatch(
      /^“.+” was replaced with “Corrected\.pdf”\.$/,
    );
    expect((await rowOf(pdf.id)).file?.filename).toBe("Corrected.pdf");
  });

  it("changes only the sections sent, and refuses over somebody else's edit", async () => {
    const [owner, guest] = [await aPerson(), await aPerson()];
    const meeting = await aMeeting(owner, { attendees: [guest] });
    const version = meeting.updatedAt.toISOString();
    const save = (args: object) =>
      callTool(guest, "save_meeting_report", {
        meeting_id: meeting.id,
        version,
        ...args,
      });
    const saved = await save({ open_questions: [], decisions: ["Drop it."] });
    const row = await rowOf(meeting.id);
    expect(row.report).toEqual({
      ...REPORT,
      openQuestions: [],
      decisions: ["Drop it."],
    });
    expect(saved.structuredContent!.version).toBe(row.updatedAt.toISOString());
    // Only what was replaced: the site keeps it nowhere.
    expect(saved.structuredContent!.replaced).toEqual({
      decisions: ["Keep it."],
      open_questions: ["How much?"],
    });
    expect(wordsOf(saved)).toContain("Changed: decisions, open_questions.");
    expect(wordsOf(await save({ summary: "Mine" }))).toContain(
      "changed these notes since that version",
    );
    expect((await rowOf(meeting.id)).report).toEqual(row.report);
    // The page would show the new notes and hide the PDF.
    const pdf = await aPdfMeeting(owner);
    const onPdf = await callTool(owner, "save_meeting_report", {
      meeting_id: pdf.id,
      version: pdf.updatedAt.toISOString(),
      summary: "x",
    });
    expect(wordsOf(onPdf)).toContain("These notes are a PDF");
    expect((await rowOf(pdf.id)).report).toBeNull();
  });

  it("deletes it once the notes are ready, as the page does", async () => {
    const m = await aPerson();
    const live = await aMeeting(m, { status: "RECORDING" });
    const meeting = await aMeeting(m);
    const remove = (meeting_id: string) =>
      callTool(m, "delete_meeting", { meeting_id });
    expect((await remove(live.id)).isError).toBe(true);
    expect(wordsOf(await remove(meeting.id))).toBe(
      "Deleted “Sync” for good: its notes and transcript, 0 to-dos and a list of 0 attendees. Nobody was told.",
    );
    expect(await prisma.meetingNote.findMany()).toHaveLength(1);
  });
});

describe("to-dos", () => {
  /** A lead with a member, and somebody of another department, all in one meeting. */
  async function team() {
    const lead = await aPerson({ role: "LEAD" });
    const seat = await prisma.departmentMembership.findFirstOrThrow({
      where: { userId: lead.id },
    });
    const member = await aPerson({
      name: "A Member",
      departmentId: seat.departmentId,
    });
    const other = await aPerson({ role: "LEAD" });
    const meeting = await aMeeting(lead, { attendees: [lead, member, other] });
    return { lead, member, other, meeting };
  }

  it("adds one, and keeps what an edit leaves out", async () => {
    const { lead, member, other, meeting } = await team();
    const { todo_id } = (
      await callTool(member, "add_meeting_todo", {
        meeting_id: meeting.id,
        title: "Call",
      })
    ).structuredContent as { todo_id: string };
    const edit = (user: User, args: object) =>
      callTool(user, "update_meeting_todo", { todo_id, ...args });
    const now = () =>
      prisma.meetingNoteTodo.findUniqueOrThrow({ where: { id: todo_id } });

    await edit(lead, { due: "2026-05-04", owner_id: member.id });
    const edited = wordsOf(await edit(member, { title: "Call them" }));
    expect(edited).toContain("Words: “Call” before, “Call them” now.");
    expect(edited).not.toContain("Due:");
    expect(await now()).toMatchObject({
      title: "Call them",
      due: new Date("2026-05-04"),
      suggestedUserId: member.id,
    });
    await edit(member, { due: null });
    expect(await now()).toMatchObject({
      due: null,
      suggestedUserId: member.id,
    });
    // The page lets nobody name an owner they could not assign to.
    for (const user of [member, other]) {
      const result = await edit(user, { owner_id: lead.id });
      expect(wordsOf(result)).toContain("people you manage");
    }
    expect((await edit(member, { due: "2026-02-31" })).isError).toBe(true);
    expect((await edit(member, {})).isError).toBe(true);
    expect(await told(member)).toEqual([]);
  });

  it("assigns one to somebody managed, once, with the to-do's own words and date", async () => {
    const { lead, member, other, meeting } = await team();
    const todo = await aTodo(meeting.id, {
      suggestedUserId: member.id,
      due: new Date("2026-05-04"),
    });
    const give = (user: User, args: object = {}) =>
      callTool(user, "delegate_meeting_todo", { todo_id: todo.id, ...args });
    expect(wordsOf(await give(member))).toBe(NOT_YOURS);
    // A lead of another department manages nobody here, so the tool isn't theirs until they do.
    const otherSeat = await prisma.departmentMembership.findFirstOrThrow({
      where: { userId: other.id },
    });
    await aPerson({ departmentId: otherSeat.departmentId });
    expect(wordsOf(await give(other))).toContain("people you manage");
    expect(wordsOf(await give(lead, { assignee_id: lead.id }))).toContain(
      "people you manage",
    );
    expect(await prisma.assignedTask.count()).toBe(0);

    const given = await give(lead);
    expect(wordsOf(given)).toContain("to A Member, due 2026-05-04");
    const task = await prisma.assignedTask.findFirstOrThrow();
    expect(task).toMatchObject({
      id: given.structuredContent!.task_id,
      userId: member.id,
      assignedById: lead.id,
      title: "Call the bank",
      deadline: new Date("2026-05-04"),
    });
    expect(await told(member)).toHaveLength(1);
    expect(wordsOf(await give(lead, { title: "Again" }))).toBe(
      "It's already been delegated.",
    );
    expect(await prisma.assignedTask.count()).toBe(1);

    // Taking the to-do off leaves the task.
    await callTool(member, "delete_meeting_todo", { todo_id: todo.id });
    expect((await rowOf(meeting.id)).todos).toEqual([]);
    expect(await prisma.assignedTask.count()).toBe(1);
  });

  it("lets an admin in the meeting assign to anyone approved", async () => {
    const [admin, someone] = [await anAdmin(), await aPerson()];
    const waiting = await prisma.user.create({
      data: { email: anEmail(), name: "Not Approved" },
    });
    const meeting = await aMeeting(admin);
    const todo = await aTodo(meeting.id);
    const give = (assignee_id: string) =>
      callTool(admin, "delegate_meeting_todo", {
        todo_id: todo.id,
        assignee_id,
      });
    for (const wrong of [waiting.id, "none"])
      expect(wordsOf(await give(wrong))).toContain("people you manage");
    expect((await give(someone.id)).isError).toBeFalsy();
  });
});

describe("send_meeting_notes", () => {
  it("emails everyone on the list, says who, and waits before doing it again", async () => {
    const [owner, mate] = [await aPerson(), await aPerson({ name: "Mate" })];
    const meeting = await aMeeting(owner, {
      attendees: [mate],
      guests: ["guest@example.com"],
    });
    const send = (more = {}) =>
      callTool(owner, "send_meeting_notes", {
        meeting_id: meeting.id,
        ...more,
      });
    const sent = await send();
    expect(wordsOf(sent)).toContain("Sent to 2 people.");
    expect(sent.structuredContent!.recipients).toEqual([
      "Mate",
      "guest@example.com",
    ]);
    expect(outside.mails.map((mail) => mail.to).sort()).toEqual(
      [mate.email, "guest@example.com"].sort(),
    );
    expect(await told(mate)).toHaveLength(1);

    expect(wordsOf(await send())).toContain("not done twice");
    expect(wordsOf(await send({ allow_repeat: true }))).toContain(
      "went out a moment ago",
    );
    expect(outside.mails).toHaveLength(2);
  });

  it("attaches a PDF, and says so when mails didn't go out", async () => {
    const m = await aPerson();
    const meeting = await aPdfMeeting(m, { guests: ["guest@example.com"] });
    const send = () =>
      callTool(m, "send_meeting_notes", { meeting_id: meeting.id });
    outside.mailWorks = false;
    // Not a plain refusal: some have arrived, and a second try reaches those again.
    const partly = await send();
    expect(wordsOf(partly)).toContain(
      "Sending again mails everybody on the list again",
    );
    expect(partly).toMatchObject({
      isError: true,
      structuredContent: { outcome: "unknown" },
    });
    expect((await rowOf(meeting.id)).sentAt).toBeNull();
    outside.mailWorks = true;
    expect(wordsOf(await send())).toContain("with the PDF attached");
    expect(outside.mails[1].attachments).toHaveLength(1);
  });

  it("doesn't say anybody was emailed where email is switched off", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const [owner, mate] = [await aPerson(), await aPerson({ name: "Mate" })];
    const meeting = await aMeeting(owner, {
      attendees: [mate],
      guests: ["guest@example.com"],
    });
    const sent = await callTool(owner, "send_meeting_notes", {
      meeting_id: meeting.id,
    });
    expect(wordsOf(sent)).toContain("nobody was emailed");
    expect(wordsOf(sent)).toContain("heard nothing: guest@example.com");
    expect(sent.structuredContent).toMatchObject({
      recipients: [],
      notified: ["Mate"],
    });
  });

  it("needs somebody to send to, and notes", async () => {
    const m = await aPerson();
    const [alone, live] = [
      await aMeeting(m),
      await aMeeting(m, { status: "PROCESSING", attendees: [m] }),
    ];
    for (const meeting_id of [alone.id, live.id])
      expect(
        (await callTool(m, "send_meeting_notes", { meeting_id })).isError,
      ).toBe(true);
    expect(outside.mails).toEqual([]);
  });
});
