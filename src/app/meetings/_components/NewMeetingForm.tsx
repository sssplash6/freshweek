"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { MAX_PDF_BYTES } from "@/lib/meetingNotes";
import { createMeetingNote } from "../actions";
import { AttendeePicker, type Person } from "./AttendeePicker";

// A text notes file is read in the browser; this keeps a stray big file out.
const MAX_FILE_BYTES = 1024 * 1024;

/**
 * Step one of a meeting: an optional title and who is present. The recorder
 * starts on the list (they're there, and the notes go to them too); they can
 * take themselves off, and still manage the meeting either way. With `upload`
 * the meeting isn't recorded: its notes are a PDF, shown as it is, or text
 * (pasted or from a file) that notes and to-dos are written from.
 */
export function NewMeetingForm({
  people,
  me,
  upload,
}: {
  people: Person[];
  me: string;
  upload: boolean;
}) {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [userIds, setUserIds] = useState<string[]>(() =>
    people.some((p) => p.id === me) ? [me] : [],
  );
  const [emails, setEmails] = useState<string[]>([]);
  const [notes, setNotes] = useState("");
  const [pdf, setPdf] = useState<File | null>(null);
  const [pasting, setPasting] = useState(false);
  const ready = !upload || (pasting ? notes.trim() !== "" : pdf != null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function next() {
    setError(null);
    start(async () => {
      const res = await createMeetingNote({
        title,
        userIds,
        emails,
        ...(upload && (pasting ? { notes } : { pdf: pdf!, pdfName: pdf!.name })),
      });
      if (!res.ok) return setError(res.error);
      router.push(`/meetings/${res.id}`);
    });
  }

  return (
    <div className="space-y-6 rounded-xl border border-line bg-surface p-5">
      <label className="block">
        <span className="text-sm font-semibold text-ink">Title</span>
        <span className="ml-2 text-xs text-muted-fg">optional, the notes suggest one</span>
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={120}
          placeholder="e.g. Weekly sync"
          className="mt-2 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-muted-fg focus:border-brand focus:outline-none"
        />
      </label>

      <div>
        <p className="text-sm font-semibold text-ink">
          Who&apos;s here?
          <span className="ml-2 text-xs font-normal text-muted-fg">
            optional, the notes are emailed to everyone on this list
          </span>
        </p>
        <div className="mt-2">
          <AttendeePicker
            people={people}
            userIds={userIds}
            emails={emails}
            onChange={(u, e) => {
              setUserIds(u);
              setEmails(e);
            }}
          />
        </div>
      </div>

      {upload && !pasting && (
        <div>
          <p className="text-sm font-semibold text-ink">Notes</p>
          <label className="mt-2 flex cursor-pointer flex-col items-center rounded-lg border border-dashed border-line px-4 py-8 text-center transition hover:bg-canvas">
            <span className="text-sm font-semibold text-brand">
              {pdf ? pdf.name : "Choose a PDF"}
            </span>
            <span className="mt-1 text-xs text-muted-fg">
              {pdf
                ? `${(pdf.size / 1024 / 1024).toFixed(1)} MB, shown on the meeting page as it is. Click to pick another.`
                : "Up to 8 MB. It's shown on the meeting page as it is."}
            </span>
            <input
              type="file"
              accept="application/pdf,.pdf"
              className="sr-only"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (!file) return;
                if (file.type !== "application/pdf" && !/\.pdf$/i.test(file.name)) {
                  return setError("Pick a PDF file.");
                }
                if (file.size > MAX_PDF_BYTES) return setError("That PDF is over 8 MB.");
                setError(null);
                setPdf(file);
              }}
            />
          </label>
          <button
            type="button"
            onClick={() => setPasting(true)}
            className="mt-2 text-xs font-semibold text-muted-fg hover:text-ink"
          >
            No PDF? Paste text instead, and get notes with to-dos written from it
          </button>
        </div>
      )}

      {upload && pasting && (
        <div>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm font-semibold text-ink">
              Notes
              <span className="ml-2 text-xs font-normal text-muted-fg">
                your own notes or a transcript, any language; they become English notes with
                to-dos
              </span>
            </p>
            <label className="cursor-pointer text-xs font-semibold text-brand hover:text-brand-dark">
              Open a text file
              <input
                type="file"
                accept=".txt,.md,.vtt,.srt,text/plain,text/markdown,text/vtt"
                className="sr-only"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  if (file.size > MAX_FILE_BYTES) return setError("That file is over 1 MB.");
                  setError(null);
                  setNotes(await file.text());
                }}
              />
            </label>
          </div>
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={14}
            placeholder="Paste the notes here, or open a .txt, .md, .vtt or .srt file."
            className="mt-2 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-muted-fg focus:border-brand focus:outline-none"
          />
          <button
            type="button"
            onClick={() => setPasting(false)}
            className="mt-1 text-xs font-semibold text-muted-fg hover:text-ink"
          >
            Upload a PDF instead
          </button>
        </div>
      )}

      {error && <p className="text-sm text-red-600">{error}</p>}

      <div className="flex justify-end">
        <button
          type="button"
          onClick={next}
          disabled={pending || !ready}
          className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark disabled:cursor-not-allowed disabled:opacity-50"
        >
          {pending
            ? upload
              ? "Uploading..."
              : "Setting up..."
            : !upload
              ? "Continue to recording"
              : pasting
                ? "Write the notes"
                : "Upload"}
        </button>
      </div>
    </div>
  );
}
