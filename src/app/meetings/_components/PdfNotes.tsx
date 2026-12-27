"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { MAX_PDF_BYTES } from "@/lib/meetingNotes";
import {
  deleteMeetingNote,
  renameMeetingNote,
  replaceMeetingPdf,
  sendMeetingNotes,
} from "../actions";
import { ConfirmPair } from "./ReportView";

/**
 * Notes uploaded as a PDF, in the browser's own PDF reader. Everyone in the
 * meeting may rename it or swap the file (`canEdit`); only whoever uploaded
 * it sends or deletes (`canManage`). `version` changes when the file does,
 * so the reader reloads instead of showing the old one.
 */
export function PdfNotes({
  meetingId,
  title,
  version,
  canManage,
  sentAtLabel,
  recipients,
}: {
  meetingId: string;
  title: string;
  version: string;
  canManage: boolean;
  sentAtLabel: string | null;
  recipients: number;
}) {
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [message, setMessage] = useState<{ text: string; bad?: boolean } | null>(null);
  const [pending, start] = useTransition();
  const src = `/api/meeting-notes/${meetingId}/pdf?v=${encodeURIComponent(version)}`;

  function run(fn: () => Promise<{ ok: boolean; error?: string }>, done?: () => void) {
    setMessage(null);
    start(async () => {
      const res = await fn();
      if (!res.ok) return setMessage({ text: res.error ?? "Something went wrong.", bad: true });
      done?.();
    });
  }

  const quiet = "rounded-full px-3 py-2 text-sm font-semibold text-muted-fg transition hover:text-ink";

  return (
    <div className="space-y-3">
      {renaming != null ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => renameMeetingNote(meetingId, renaming), () => setRenaming(null));
          }}
        >
          <input
            value={renaming}
            onChange={(e) => setRenaming(e.target.value)}
            maxLength={120}
            autoFocus
            aria-label="Meeting title"
            className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink focus:border-brand focus:outline-none"
          />
          <button
            type="submit"
            disabled={pending}
            className="rounded-full bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark disabled:opacity-50"
          >
            Save
          </button>
          <button type="button" onClick={() => setRenaming(null)} className={quiet}>
            Cancel
          </button>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {canManage && (
            <button
              type="button"
              disabled={pending}
              onClick={() =>
                run(
                  () => sendMeetingNotes(meetingId),
                  () =>
                    setMessage({
                      text: `Sent to ${recipients} ${recipients === 1 ? "person" : "people"}, with the PDF attached.`,
                    }),
                )
              }
              className="rounded-full bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark disabled:cursor-not-allowed disabled:opacity-50"
            >
              {sentAtLabel ? "Send again" : "Send to attendees"}
            </button>
          )}
          <a
            href={src}
            target="_blank"
            rel="noopener"
            className="rounded-full border border-line px-3.5 py-2 text-sm font-semibold text-ink transition hover:bg-canvas"
          >
            Open
          </a>
          <button type="button" onClick={() => setRenaming(title)} className={quiet}>
            Rename
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={() => fileInput.current?.click()}
            className={quiet}
          >
            {pending ? "Working..." : "Replace PDF"}
          </button>
          <input
            ref={fileInput}
            type="file"
            accept="application/pdf,.pdf"
            className="sr-only"
            tabIndex={-1}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              if (file.size > MAX_PDF_BYTES) {
                return setMessage({ text: "That PDF is over 8 MB.", bad: true });
              }
              run(
                () => replaceMeetingPdf(meetingId, file, file.name),
                () => setMessage({ text: "PDF replaced." }),
              );
            }}
          />
          {canManage &&
            (confirmDelete ? (
              <ConfirmPair
                label="Delete this meeting and its PDF? Assigned tasks stay."
                go="Delete"
                danger
                onGo={() => run(() => deleteMeetingNote(meetingId), () => router.push("/meetings"))}
                onCancel={() => setConfirmDelete(false)}
              />
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="rounded-full px-3 py-2 text-sm font-semibold text-red-600 transition hover:text-red-700"
              >
                Delete
              </button>
            ))}
        </div>
      )}
      {(message || (canManage && sentAtLabel)) && (
        <p className={`text-xs ${message?.bad ? "text-red-600" : "text-muted-fg"}`}>
          {message?.text ?? `Last sent ${sentAtLabel}.`}
        </p>
      )}

      <iframe
        key={version}
        src={src}
        title={`${title} (PDF)`}
        className="h-[80vh] w-full rounded-xl border border-line bg-surface"
      />
    </div>
  );
}
