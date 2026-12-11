"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  listToText,
  textToList,
  textToTopics,
  topicsToText,
  type MeetingReport,
} from "@/lib/meetingNotes";
import {
  deleteMeetingNote,
  regenerateMeetingNotes,
  renameMeetingNote,
  saveMeetingReport,
  sendMeetingNotes,
} from "../actions";

const LISTS = [
  ["decisions", "Decisions"],
  ["takeaways", "Takeaways"],
  ["openQuestions", "Open questions"],
] as const;

/**
 * The written notes. Everyone in the meeting may edit them (`canEdit`); only
 * whoever recorded it sends, rewrites or deletes (`canManage`). `version` is
 * the row's updatedAt, so a save over someone else's newer edit is refused.
 */
export function ReportView({
  meetingId,
  title,
  report,
  version,
  canEdit,
  canManage,
  sentAtLabel,
  recipients,
}: {
  meetingId: string;
  title: string;
  report: MeetingReport;
  version: string;
  canEdit: boolean;
  canManage: boolean;
  sentAtLabel: string | null;
  recipients: number;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState<"rewrite" | "delete" | null>(null);
  const [message, setMessage] = useState<{ text: string; bad?: boolean } | null>(null);
  const [pending, start] = useTransition();

  const [draft, setDraft] = useState(() => toDraft(title, report));

  function run(fn: () => Promise<{ ok: boolean; error?: string }>, done?: () => void) {
    setMessage(null);
    start(async () => {
      const res = await fn();
      if (!res.ok) return setMessage({ text: res.error ?? "Something went wrong.", bad: true });
      done?.();
    });
  }

  function save() {
    const next: MeetingReport = {
      title: report.title,
      summary: draft.summary,
      topics: textToTopics(draft.topics),
      decisions: textToList(draft.decisions),
      takeaways: textToList(draft.takeaways),
      openQuestions: textToList(draft.openQuestions),
    };
    run(
      async () => {
        const saved = await saveMeetingReport(meetingId, next, version);
        if (!saved.ok || draft.title.trim() === title) return saved;
        return renameMeetingNote(meetingId, draft.title);
      },
      () => setEditing(false),
    );
  }

  if (editing) {
    return (
      <div className="space-y-4 rounded-xl border border-line bg-surface p-5">
        <Field label="Title">
          <input
            value={draft.title}
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            maxLength={120}
            className={inputClass}
          />
        </Field>
        <Field label="Summary">
          <textarea
            value={draft.summary}
            onChange={(e) => setDraft({ ...draft, summary: e.target.value })}
            rows={4}
            className={inputClass}
          />
        </Field>
        <Field label="Discussion" hint={'A topic on its own line, its points under it starting with "- "'}>
          <textarea
            value={draft.topics}
            onChange={(e) => setDraft({ ...draft, topics: e.target.value })}
            rows={12}
            className={`${inputClass} font-mono text-xs`}
          />
        </Field>
        {LISTS.map(([key, label]) => (
          <Field key={key} label={label} hint="One per line">
            <textarea
              value={draft[key]}
              onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
              rows={4}
              className={inputClass}
            />
          </Field>
        ))}
        {message && <p className={`text-sm ${message.bad ? "text-red-600" : "text-muted-fg"}`}>{message.text}</p>}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() => {
              setDraft(toDraft(title, report));
              setEditing(false);
              setMessage(null);
            }}
            className="rounded-lg px-3 py-2 text-sm font-semibold text-muted-fg transition hover:text-ink"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={save}
            disabled={pending}
            className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark disabled:opacity-50"
          >
            {pending ? "Saving..." : "Save notes"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {canEdit && (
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
                    text: `Sent to ${recipients} ${recipients === 1 ? "person" : "people"}.`,
                  }),
              )
            }
            className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark disabled:cursor-not-allowed disabled:opacity-50"
          >
            {sentAtLabel ? "Send again" : "Send to attendees"}
          </button>
          )}
          <button
            type="button"
            onClick={() => {
              setDraft(toDraft(title, report));
              setEditing(true);
            }}
            className="rounded-lg border border-line px-3.5 py-2 text-sm font-semibold text-ink transition hover:bg-canvas"
          >
            Edit notes
          </button>
          {!canManage ? null : confirm === "rewrite" ? (
            <ConfirmPair
              label="Rewrite from the transcript? Your edits and unassigned to-dos are replaced."
              go="Rewrite"
              onGo={() => run(() => regenerateMeetingNotes(meetingId), () => setConfirm(null))}
              onCancel={() => setConfirm(null)}
            />
          ) : confirm === "delete" ? (
            <ConfirmPair
              label="Delete this meeting, its notes and transcript? Assigned tasks stay."
              go="Delete"
              danger
              onGo={() =>
                run(() => deleteMeetingNote(meetingId), () => router.push("/meetings"))
              }
              onCancel={() => setConfirm(null)}
            />
          ) : (
            <>
              <button
                type="button"
                onClick={() => setConfirm("rewrite")}
                className="rounded-lg px-3 py-2 text-sm font-semibold text-muted-fg transition hover:text-ink"
              >
                Rewrite notes
              </button>
              <button
                type="button"
                onClick={() => setConfirm("delete")}
                className="rounded-lg px-3 py-2 text-sm font-semibold text-red-600 transition hover:text-red-700"
              >
                Delete
              </button>
            </>
          )}
        </div>
      )}
      {canEdit && (message || (canManage && sentAtLabel)) && (
        <p className={`-mt-3 text-xs ${message?.bad ? "text-red-600" : "text-muted-fg"}`}>
          {message?.text ?? `Last sent ${sentAtLabel}.`}
        </p>
      )}

      {report.summary && (
        <section>
          <SectionTitle>Summary</SectionTitle>
          <p className="text-sm leading-relaxed text-ink">{report.summary}</p>
        </section>
      )}

      {report.topics.length > 0 && (
        <section>
          <SectionTitle>Discussion</SectionTitle>
          <div className="space-y-4">
            {report.topics.map((t, i) => (
              <div key={i}>
                {t.title && <h3 className="text-sm font-semibold text-ink">{t.title}</h3>}
                <Bullets items={t.points} />
              </div>
            ))}
          </div>
        </section>
      )}

      {LISTS.map(([key, label]) =>
        report[key].length > 0 ? (
          <section key={key}>
            <SectionTitle>{label}</SectionTitle>
            <Bullets items={report[key]} />
          </section>
        ) : null,
      )}
    </div>
  );
}

function toDraft(title: string, r: MeetingReport) {
  return {
    title,
    summary: r.summary,
    topics: topicsToText(r.topics),
    decisions: listToText(r.decisions),
    takeaways: listToText(r.takeaways),
    openQuestions: listToText(r.openQuestions),
  };
}

const inputClass =
  "mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink focus:border-brand focus:outline-none";

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="text-sm font-semibold text-ink">{label}</span>
      {hint && <span className="ml-2 text-xs text-muted-fg">{hint}</span>}
      {children}
    </label>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-muted-fg">{children}</h2>
  );
}

function Bullets({ items }: { items: string[] }) {
  return (
    <ul className="mt-1 space-y-1">
      {items.map((p, i) => (
        <li key={i} className="flex gap-2 text-sm leading-relaxed text-ink">
          <span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-muted-fg" aria-hidden="true" />
          <span>{p}</span>
        </li>
      ))}
    </ul>
  );
}

export function ConfirmPair({
  label,
  go,
  danger,
  onGo,
  onCancel,
}: {
  label: string;
  go: string;
  danger?: boolean;
  onGo: () => void;
  onCancel: () => void;
}) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2 text-xs text-muted-fg">
      {label}
      <button
        type="button"
        onClick={onGo}
        className={`rounded-lg px-3 py-1.5 text-xs font-semibold text-white ${
          danger ? "bg-red-600 hover:bg-red-700" : "bg-brand hover:bg-brand-dark"
        }`}
      >
        {go}
      </button>
      <button type="button" onClick={onCancel} className="font-semibold text-muted-fg hover:text-ink">
        Cancel
      </button>
    </span>
  );
}
