// Meeting notes: the pure parts (no database), shared by the server jobs, the
// pages and the tests. A recorded meeting becomes a transcript (as spoken, any
// language) and then a MeetingReport, always written in English, plus to-dos
// that are stored as their own rows because they carry delegation state.

/** The narrative part of the notes, stored as MeetingNote.report. */
export type MeetingReport = {
  title: string;
  summary: string;
  topics: { title: string; points: string[] }[];
  decisions: string[];
  takeaways: string[];
  openQuestions: string[];
};

/** A to-do as the notes model proposes it, before it becomes a row. */
export type AiTodo = { task: string; owner: string; due: string };

const stringList = { type: "array", items: { type: "string" } };

/**
 * The MIME type of a "piece" that holds notes someone uploaded as text instead
 * of recording: it arrives with its transcript already set, so the usual
 * end-of-meeting pass turns it into notes without transcribing anything.
 */
export const WRITTEN_NOTES = "text/plain";

/**
 * Notes uploaded as a PDF are stored and shown as they are. The cap stays
 * under the 10 MB request body the proxy buffers (Next's default).
 */
export const MAX_PDF_BYTES = 8 * 1024 * 1024;

/** Every PDF starts with "%PDF-"; a renamed file of another kind doesn't. */
export function isPdf(bytes: Uint8Array): boolean {
  return [0x25, 0x50, 0x44, 0x46, 0x2d].every((b, i) => bytes[i] === b);
}

/** The JSON schema the notes model must answer in (strict mode). */
export const REPORT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "title",
    "summary",
    "topics",
    "decisions",
    "takeaways",
    "openQuestions",
    "todos",
  ],
  properties: {
    title: { type: "string" },
    summary: { type: "string" },
    topics: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "points"],
        properties: { title: { type: "string" }, points: stringList },
      },
    },
    decisions: stringList,
    takeaways: stringList,
    openQuestions: stringList,
    todos: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["task", "owner", "due"],
        properties: {
          task: { type: "string" },
          owner: { type: "string" },
          due: { type: "string" },
        },
      },
    },
  },
} as const;

/**
 * The instructions for the notes model. `meetingDay` is the Tashkent calendar
 * day the meeting was held ("Monday, 2026-12-01"), so "by Thursday" can be
 * resolved to a date. `written` when the text is uploaded notes, not a
 * transcript of our own recording.
 */
export function notesPrompt(opts: {
  transcript: string;
  attendees: string[];
  meetingDay: string;
  written?: boolean;
}): { system: string; user: string } {
  const source = opts.written
    ? [
        "The text is what someone uploaded for this meeting: their own notes, or a transcript or summary from another tool. It may be in Uzbek, Russian or English, or a mix.",
        "If it is already notes, reorganise them into the sections below and keep every point, number, decision and action. If it is a verbatim transcript (speaker names, timestamps, back-and-forth talk), write notes from it as from a recording: skip greetings and small talk, and never write a timestamp in the notes.",
      ]
    : [
        "The transcript is machine-made from a recording. Speakers switch between Uzbek, Russian and English, sometimes mid-sentence, and the transcription has errors: read through them for the intended meaning.",
        "Where the recording could tell voices apart, lines start with a label like 'Speaker 1:'. The numbering restarts with every part of the recording (parts are separated by a blank line), so Speaker 1 in one part may be someone else in the next. Use the labels only to follow who said what; work out who a speaker is from names and how people address each other. Never write a speaker label in the notes or as a to-do owner.",
      ];
  const system = [
    "You write meeting notes for Freshman Academy, an education company in Tashkent.",
    ...source,
    "Write EVERYTHING in clear, plain English, including the title, every point and every to-do, whatever language it was said in. Keep people's names as names (Latin script).",
    "Be faithful: only include what was actually said. Never invent facts, numbers, owners or dates. If something was unclear, leave it out or list it under openQuestions.",
    "title: at most 8 words, naming the meeting's main subject.",
    "summary: 2 to 4 sentences on what the meeting covered and concluded.",
    "topics: the discussion in the order it happened, each with a short title and the substantive points (facts, numbers, opinions with who held them when clear). Skip greetings and small talk.",
    "decisions: things the group agreed or decided. takeaways: important insights or information worth remembering that are not decisions. openQuestions: unresolved issues or things to follow up.",
    "todos: concrete actions someone agreed to do or was asked to do. task starts with a verb and makes sense on its own. owner is the responsible person's name exactly as written in the attendee list when they are on it, otherwise the name as spoken, or an empty string if nobody was named. due is a YYYY-MM-DD date when a deadline was stated (resolve relative days like 'Thursday' or 'next week' against the meeting day; 'next week' means that week's Friday), otherwise an empty string.",
    "Use empty arrays for sections with nothing in them. Use short, direct sentences, no filler, and no em dashes.",
  ].join("\n");

  const user = [
    `Meeting day: ${opts.meetingDay}`,
    `Attendees: ${opts.attendees.length > 0 ? opts.attendees.join(", ") : "(not recorded)"}`,
    "",
    opts.written ? "Uploaded notes:" : "Transcript:",
    opts.transcript,
  ].join("\n");

  return { system, user };
}

const clean = (v: unknown, max: number): string =>
  typeof v === "string"
    ? v.replace(/\s*\u2014\s*/g, ", ").replace(/\s+/g, " ").trim().slice(0, max)
    : "";

const cleanList = (v: unknown, max = 600): string[] =>
  Array.isArray(v) ? v.map((x) => clean(x, max)).filter(Boolean).slice(0, 60) : [];

/**
 * Validate and tidy the model's answer: trims, drops empties, caps lengths,
 * turns stray em dashes into commas (house style), and keeps `due` only when
 * it is a real YYYY-MM-DD date. Throws if the core is missing.
 */
export function parseAiReport(raw: unknown): {
  report: MeetingReport;
  todos: AiTodo[];
} {
  if (!raw || typeof raw !== "object") throw new Error("Notes were not an object.");
  const r = raw as Record<string, unknown>;

  const report: MeetingReport = {
    title: clean(r.title, 120),
    summary: clean(r.summary, 2000),
    topics: (Array.isArray(r.topics) ? r.topics : [])
      .map((t) => {
        const o = (t ?? {}) as Record<string, unknown>;
        return { title: clean(o.title, 200), points: cleanList(o.points) };
      })
      .filter((t) => t.title || t.points.length > 0)
      .slice(0, 40),
    decisions: cleanList(r.decisions),
    takeaways: cleanList(r.takeaways),
    openQuestions: cleanList(r.openQuestions),
  };
  if (!report.summary && report.topics.length === 0) {
    throw new Error("Notes came back empty.");
  }

  const todos = (Array.isArray(r.todos) ? r.todos : [])
    .map((t) => {
      const o = (t ?? {}) as Record<string, unknown>;
      const due = clean(o.due, 10);
      return {
        task: clean(o.task, 300),
        owner: clean(o.owner, 120),
        due: /^\d{4}-\d{2}-\d{2}$/.test(due) && !Number.isNaN(Date.parse(due)) ? due : "",
      };
    })
    .filter((t) => t.task)
    .slice(0, 60);

  return { report, todos };
}

/** A stored report, read defensively (older or hand-edited rows). */
export function readReport(json: unknown): MeetingReport | null {
  if (!json || typeof json !== "object") return null;
  try {
    return parseAiReport({ ...(json as object), todos: [] }).report;
  } catch {
    return null;
  }
}

/**
 * The platform account a spoken owner name refers to: an exact full-name
 * match first, then a first name that only one person has. Attendees are
 * tried before everyone else, so "Doston" means the Doston who was there.
 * Null when it is ambiguous or unknown (the recorder picks by hand).
 */
export function matchOwner(
  owner: string,
  attendees: { id: string; name: string | null }[],
  everyone: { id: string; name: string | null }[],
): string | null {
  const want = owner.trim().toLowerCase();
  if (!want) return null;
  for (const pool of [attendees, everyone]) {
    const named = pool.filter((p) => p.name?.trim());
    const full = named.filter((p) => p.name!.trim().toLowerCase() === want);
    if (full.length === 1) return full[0].id;
    const first = want.split(/\s+/)[0];
    const byFirst = named.filter(
      (p) => p.name!.trim().toLowerCase().split(/\s+/)[0] === first,
    );
    if (byFirst.length === 1) return byFirst[0].id;
    if (full.length > 1 || byFirst.length > 1) return null; // ambiguous here
  }
  return null;
}

/** Topics as editable text: a title line, then "- point" lines. */
export function topicsToText(topics: MeetingReport["topics"]): string {
  return topics
    .map((t) => [t.title, ...t.points.map((p) => `- ${p}`)].join("\n"))
    .join("\n\n");
}

/** The inverse of topicsToText. Points before any title get an empty title. */
export function textToTopics(text: string): MeetingReport["topics"] {
  const topics: MeetingReport["topics"] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const point = line.match(/^[-*\u2022]\s*(.*)$/);
    if (point) {
      if (topics.length === 0) topics.push({ title: "", points: [] });
      if (point[1].trim()) topics[topics.length - 1].points.push(point[1].trim());
    } else {
      topics.push({ title: line, points: [] });
    }
  }
  return topics;
}

/** Bullet lists as editable text, one item per line, and back. */
export const listToText = (items: string[]) => items.join("\n");
export const textToList = (text: string) =>
  text
    .split("\n")
    .map((l) => l.replace(/^[-*\u2022]\s*/, "").trim())
    .filter(Boolean);

/** Tidy an edited report the same way the model's answer is tidied. */
export function normalizeReport(r: MeetingReport): MeetingReport {
  return parseAiReport({ ...r, todos: [] }).report;
}

/**
 * A diarized transcription's `words` as speaker turns, one line each
 * ("Speaker 1: ..."), numbered in order of first appearance; null when the
 * words carry no speaker numbers, so the caller keeps the plain text. A word
 * without a number stays with the speaker around it. Each piece of a
 * recording is diarized on its own, so numbers only hold within one piece.
 */
export function speakerTurns(words: unknown): string | null {
  if (!Array.isArray(words)) return null;
  // Words before the first number go with the first numbered speaker.
  let last: unknown = words.find((w) => typeof w?.speaker === "number")?.speaker;
  if (last === undefined) return null;
  const order = new Map<unknown, number>();
  const lines: string[] = [];
  for (const w of words) {
    const word = typeof w?.word === "string" ? w.word.trim() : "";
    if (!word) continue;
    const speaker = typeof w.speaker === "number" ? w.speaker : last;
    if (!order.has(speaker)) order.set(speaker, order.size + 1);
    if (speaker !== last || lines.length === 0) lines.push(`Speaker ${order.get(speaker)}:`);
    lines[lines.length - 1] += ` ${word}`;
    last = speaker;
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

/**
 * A minute or more of audio with next to no words in it. Real meetings run at
 * 250 letters a minute and up; under 20 the microphone gave nothing usable.
 */
export function barelyHeard(p: { transcript: string | null; durationMs: number }): boolean {
  if (p.transcript == null || p.durationMs < 60_000) return false;
  return p.transcript.trim().length < (p.durationMs / 60_000) * 20;
}

/**
 * Nothing in the whole recording to write notes from: a minute or more, and no
 * part with real talk. Judged part by part, so a talk at the start survives a
 * recording that nobody stopped for hours.
 */
export function nothingSaid(pieces: { transcript: string | null; durationMs: number }[]): boolean {
  const heard = pieces.filter((p) => p.transcript != null);
  return (
    heard.reduce((sum, p) => sum + p.durationMs, 0) >= 60_000 &&
    heard.every((p) => barelyHeard({ ...p, durationMs: Math.max(p.durationMs, 60_000) }))
  );
}

/** Whether a failed meeting's error says that no speech was found in it. */
export function isNoSpeech(error: string | null): boolean {
  return /^(No|Almost no) speech /.test(error ?? "");
}

/** How much of the latest audio has no words in it. Pieces newest first. */
export function noWordsMs(pieces: { transcript: string | null; durationMs: number }[]): number {
  let ms = 0;
  for (const p of pieces) {
    if (p.transcript == null) continue; // not listened to yet
    if (!barelyHeard(p)) break;
    ms += p.durationMs;
  }
  return ms;
}

/** The transcription `format` for a recorded MIME type, or null if unsupported. */
export function audioFormat(mime: string): string | null {
  const base = mime.split(";")[0].trim().toLowerCase();
  return (
    {
      "audio/webm": "webm",
      "audio/ogg": "ogg",
      "audio/mp4": "m4a",
      "audio/x-m4a": "m4a",
      "audio/aac": "aac",
      "audio/mpeg": "mp3",
      "audio/wav": "wav",
      "audio/x-wav": "wav",
    }[base] ?? null
  );
}

/** A plausible email address (guests are invited by email only). */
export function isEmail(s: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s.trim()) && s.trim().length <= 254;
}

/** "1 h 05 min" / "12 min" / "40 s" for a recorded length. */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}

/**
 * The notes as a plain-text email body. `link` only for platform accounts.
 * No `report` means the notes are a PDF, attached to the email.
 */
export function notesEmailText(opts: {
  title: string;
  when: string;
  attendees: string[];
  report: MeetingReport | null;
  todos: { title: string; owner: string | null; due: string | null }[];
  link?: string;
  uploaded?: boolean;
}): string {
  const r = opts.report;
  const out: string[] = [opts.title, opts.when];
  if (opts.attendees.length > 0) out.push(`Attendees: ${opts.attendees.join(", ")}`);
  if (!r) out.push("", "The notes are in the attached PDF.");
  const section = (name: string, lines: string[]) => {
    if (lines.length > 0) out.push("", name.toUpperCase(), ...lines);
  };
  section("Summary", r?.summary ? [r.summary] : []);
  section(
    "Discussion",
    (r?.topics ?? []).flatMap((t, i) => [
      ...(i > 0 ? [""] : []),
      ...(t.title ? [t.title] : []),
      ...t.points.map((p) => `- ${p}`),
    ]),
  );
  section("Decisions", (r?.decisions ?? []).map((d) => `- ${d}`));
  section("Takeaways", (r?.takeaways ?? []).map((d) => `- ${d}`));
  section(
    "To-dos",
    opts.todos.map((t) => {
      const meta = [t.owner, t.due ? `due ${t.due}` : null].filter(Boolean);
      return `- ${t.title}${meta.length > 0 ? ` (${meta.join(", ")})` : ""}`;
    }),
  );
  section("Open questions", (r?.openQuestions ?? []).map((d) => `- ${d}`));
  if (opts.link) out.push("", `Read them online: ${opts.link}`);
  if (r) {
    out.push(
      "",
      opts.uploaded
        ? "Notes written by FreshWeek from what was uploaded for the meeting."
        : "Notes written by FreshWeek from the meeting recording.",
    );
  }
  return out.join("\n");
}
