import { describe, expect, it } from "vitest";
import {
  audioFormat,
  barelyHeard,
  isEmail,
  isPdf,
  matchOwner,
  noWordsMs,
  nothingSaid,
  notesEmailText,
  notesPrompt,
  parseAiReport,
  speakerTurns,
  textToList,
  textToTopics,
  topicsToText,
} from "./meetingNotes";

const people = [
  { id: "d1", name: "Doston Rajabov" },
  { id: "d2", name: "Doston Karimov" },
  { id: "s1", name: "Shakhzod Akhmedov" },
  { id: "v1", name: "Valera Kim" },
  { id: "x", name: null },
];

describe("matchOwner", () => {
  it("matches a full name, then a unique first name", () => {
    expect(matchOwner("Shakhzod Akhmedov", [], people)).toBe("s1");
    expect(matchOwner("valera", [], people)).toBe("v1");
  });
  it("refuses an ambiguous first name unless an attendee settles it", () => {
    expect(matchOwner("Doston", [], people)).toBeNull();
    expect(matchOwner("Doston", [people[1]], people)).toBe("d2");
    expect(matchOwner("Doston Rajabov", [], people)).toBe("d1");
  });
  it("returns null for nobody or a stranger", () => {
    expect(matchOwner("", people, people)).toBeNull();
    expect(matchOwner("Sanjar", people, people)).toBeNull();
  });
});

describe("audio without words", () => {
  const talk = { transcript: "x".repeat(800), durationMs: 188_000 };
  const silent = { transcript: "", durationMs: 240_000 };
  it("tells a dead microphone from a slow meeting", () => {
    expect(barelyHeard(talk)).toBe(false);
    expect(barelyHeard(silent)).toBe(true);
    expect(barelyHeard({ transcript: "Speaker 1: Assalomu alayku", durationMs: 231_000 })).toBe(true);
    expect(barelyHeard({ transcript: "", durationMs: 20_000 })).toBe(false); // too short to say
    expect(barelyHeard({ transcript: null, durationMs: 240_000 })).toBe(false); // not listened to
  });
  it("keeps a talk at the start of a recording nobody stopped", () => {
    expect(nothingSaid([talk, talk, ...Array(30).fill(silent)])).toBe(false);
    expect(nothingSaid([{ transcript: "Speaker 1: Assalomu alayku", durationMs: 231_000 }, silent])).toBe(true);
    expect(nothingSaid([silent, { transcript: "", durationMs: 5_000 }])).toBe(true);
    expect(nothingSaid([{ transcript: "Test, one two", durationMs: 20_000 }])).toBe(false);
  });
  it("counts only the latest stretch and skips what is still being read", () => {
    const pending = { transcript: null, durationMs: 200_000 };
    expect(noWordsMs([pending, silent, silent, talk, silent])).toBe(480_000);
    expect(noWordsMs([talk, silent])).toBe(0);
    expect(noWordsMs([])).toBe(0);
  });
});

describe("parseAiReport", () => {
  it("tidies the model's answer and keeps only real dates", () => {
    const { report, todos } = parseAiReport({
      title: "  Weekly  sync ",
      summary: "We met \u2014 and decided.",
      topics: [{ title: "Payroll", points: ["Due Thursday", " "] }, { title: "", points: [] }],
      decisions: ["Move sync", ""],
      takeaways: [],
      openQuestions: [42],
      todos: [
        { task: "Send report", owner: "Valera", due: "2026-12-03" },
        { task: "Book room", owner: "", due: "next week" },
        { task: " ", owner: "x", due: "" },
      ],
    });
    expect(report.title).toBe("Weekly sync");
    expect(report.summary).toBe("We met, and decided.");
    expect(report.topics).toEqual([{ title: "Payroll", points: ["Due Thursday"] }]);
    expect(report.decisions).toEqual(["Move sync"]);
    expect(report.openQuestions).toEqual([]);
    expect(todos).toEqual([
      { task: "Send report", owner: "Valera", due: "2026-12-03" },
      { task: "Book room", owner: "", due: "" },
    ]);
  });
  it("throws when there is nothing to show", () => {
    expect(() => parseAiReport({ summary: "", topics: [] })).toThrow();
    expect(() => parseAiReport(null)).toThrow();
  });
});

describe("editing text round trips", () => {
  it("topics", () => {
    const topics = [
      { title: "Payroll", points: ["Send by Thursday", "Check invoices"] },
      { title: "Sync", points: [] },
    ];
    expect(textToTopics(topicsToText(topics))).toEqual(topics);
    expect(textToTopics("- orphan point\nTitle\n* star point")).toEqual([
      { title: "", points: ["orphan point"] },
      { title: "Title", points: ["star point"] },
    ]);
  });
  it("lists", () => {
    expect(textToList("- one\n\n\u2022 two\nthree ")).toEqual(["one", "two", "three"]);
  });
});

describe("small helpers", () => {
  it("maps recorder MIME types to transcription formats", () => {
    expect(audioFormat("audio/webm;codecs=opus")).toBe("webm");
    expect(audioFormat("audio/mp4")).toBe("m4a");
    expect(audioFormat("video/webm")).toBeNull();
  });
  it("turns diarized words into speaker lines", () => {
    const w = (word: string, speaker?: number) => ({ word, speaker });
    expect(
      speakerTurns([w("Uh"), w("Hi,", 2), w("Shakhzod."), w("Hello.", 0), w(" "), w("Bye.", 2)]),
    ).toBe("Speaker 1: Uh Hi, Shakhzod.\nSpeaker 2: Hello.\nSpeaker 1: Bye.");
    expect(speakerTurns([w("Hi")])).toBeNull();
    expect(speakerTurns([])).toBeNull();
    expect(speakerTurns(undefined)).toBeNull();
  });
  it("checks guest emails", () => {
    expect(isEmail("guest@newuu.uz")).toBe(true);
    expect(isEmail("not an email")).toBe(false);
    expect(isEmail("a@b")).toBe(false);
  });
});

describe("notesPrompt", () => {
  const base = { transcript: "Doston: send the report", attendees: [], meetingDay: "Friday, 2026-12-11" };
  it("treats uploaded notes as written text, not a recording", () => {
    const written = notesPrompt({ ...base, written: true });
    expect(written.system).not.toMatch(/machine-made|Speaker 1/);
    expect(written.system).toMatch(/keep every point/);
    expect(written.user).toMatch(/^Uploaded notes:$/m);
    const recorded = notesPrompt(base);
    expect(recorded.system).toMatch(/machine-made/);
    expect(recorded.user).toMatch(/^Transcript:$/m);
  });
});

describe("notesEmailText", () => {
  it("says where uploaded notes came from", () => {
    const report = { title: "T", summary: "S", topics: [], decisions: [], takeaways: [], openQuestions: [] };
    const opts = { title: "T", when: "w", attendees: [], report, todos: [] };
    expect(notesEmailText({ ...opts, uploaded: true })).toMatch(/from what was uploaded for the meeting\.$/);
    expect(notesEmailText(opts)).toMatch(/from the meeting recording\.$/);
    const pdf = notesEmailText({ ...opts, report: null });
    expect(pdf).toMatch(/attached PDF/);
    expect(pdf).not.toMatch(/SUMMARY|Notes written by/);
  });
  it("recognises a PDF by its header, not its name", () => {
    expect(isPdf(new TextEncoder().encode("%PDF-1.7\n..."))).toBe(true);
    expect(isPdf(new TextEncoder().encode("<html>"))).toBe(false);
    expect(isPdf(new Uint8Array())).toBe(false);
  });
});
