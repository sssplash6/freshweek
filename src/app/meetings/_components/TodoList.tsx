"use client";

import { useState, useTransition } from "react";
import { Picker } from "@/app/_components/Picker";
import {
  addMeetingTodo,
  delegateMeetingTodo,
  deleteMeetingTodo,
  updateMeetingTodo,
} from "../actions";
import type { Person } from "./AttendeePicker";

export type TodoView = {
  id: string;
  title: string;
  /** The owner as the notes heard it, when no account matched. */
  ownerName: string | null;
  suggestedUserId: string | null;
  due: string | null; // YYYY-MM-DD
  delegated: { name: string; dueLabel: string | null } | null;
};

/**
 * The meeting's to-dos. The recorder edits them and, for the people they may
 * assign to (`assignable`), confirms the suggested owner and due date and
 * delegates each one (it becomes a weekly task on that person's dashboard).
 * Attendees, and a recorder with nobody to assign to, see the list.
 */
export function TodoList({
  meetingId,
  todos,
  people,
  assignable,
  canEdit,
}: {
  meetingId: string;
  todos: TodoView[];
  people: Person[];
  assignable: Person[];
  canEdit: boolean;
}) {
  const canDelegate = canEdit && assignable.length > 0;
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  // Each row's current choice, so "Assign all" can see them.
  const [choice, setChoice] = useState<Record<string, { userId: string | null; title: string; due: string | null }>>(
    () => Object.fromEntries(todos.map((t) => [t.id, { userId: t.suggestedUserId, title: t.title, due: t.due }])),
  );
  const pick = (id: string) =>
    choice[id] ?? { userId: null, title: todos.find((t) => t.id === id)?.title ?? "", due: null };

  const open = todos.filter((t) => !t.delegated);
  const mayAssign = new Set(assignable.map((p) => p.id));
  const ready = canDelegate
    ? open.filter((t) => mayAssign.has(pick(t.id).userId ?? ""))
    : [];

  function run(fn: () => Promise<{ ok: boolean; error?: string } | void>) {
    setError(null);
    start(async () => {
      const res = await fn();
      if (res && !res.ok) setError(res.error ?? "Something went wrong.");
    });
  }

  function save(id: string, next: { userId: string | null; title: string; due: string | null }) {
    setChoice((c) => ({ ...c, [id]: next }));
    if (!next.title.trim()) return;
    run(() => updateMeetingTodo(id, { title: next.title, due: next.due, suggestedUserId: next.userId }));
  }

  function delegate(id: string) {
    const c = pick(id);
    if (!c.userId) return setError("Pick who it goes to first.");
    run(() => delegateMeetingTodo(id, c.userId!, c.title, c.due));
  }

  function delegateAll() {
    run(async () => {
      for (const t of ready) {
        const c = pick(t.id);
        const res = await delegateMeetingTodo(t.id, c.userId!, c.title, c.due);
        if (!res.ok) return res;
      }
    });
  }

  const nameOf = (id: string | null) => people.find((p) => p.id === id)?.name ?? null;

  return (
    <section>
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-fg">To-dos</h2>
        {canDelegate && ready.length > 1 && (
          <button
            type="button"
            onClick={delegateAll}
            disabled={pending}
            className="rounded-lg bg-brand px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-brand-dark disabled:opacity-60"
          >
            Assign all {ready.length}
          </button>
        )}
      </div>

      {todos.length === 0 && !canEdit && (
        <p className="text-sm text-muted-fg">No to-dos came out of this meeting.</p>
      )}

      <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
        {todos.map((t) => {
          if (t.delegated || !canEdit) {
            const owner = t.delegated?.name ?? nameOf(t.suggestedUserId) ?? t.ownerName;
            const due = t.delegated?.dueLabel ?? t.due;
            return (
              <li key={t.id} className="flex items-start gap-3 px-4 py-3">
                {t.delegated ? (
                  <svg viewBox="0 0 24 24" className="mt-0.5 h-4 w-4 shrink-0 text-brand" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-label="Delegated">
                    <path d="M5 12l5 5L20 7" />
                  </svg>
                ) : (
                  <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-muted-fg" aria-hidden="true" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-ink">{t.title}</p>
                  {(owner || due) && (
                    <p className="mt-0.5 text-xs text-muted-fg">
                      {[t.delegated ? `Assigned to ${owner}` : owner, due ? `due ${due}` : null]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  )}
                </div>
                {canEdit && (
                  <button
                    type="button"
                    onClick={() => run(() => deleteMeetingTodo(t.id))}
                    aria-label="Remove from the notes"
                    title="Remove from the notes (the assigned task stays)"
                    className="shrink-0 rounded p-1 text-muted-fg transition hover:text-red-600"
                  >
                    <XIcon />
                  </button>
                )}
              </li>
            );
          }

          const c = pick(t.id);
          const chosen = nameOf(c.userId);
          return (
            <li key={t.id} className="px-4 py-3">
              <div className="flex items-start gap-2">
                <input
                  value={c.title}
                  onChange={(e) => setChoice((all) => ({ ...all, [t.id]: { ...c, title: e.target.value } }))}
                  onBlur={() => c.title !== t.title && save(t.id, c)}
                  aria-label="To-do"
                  className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1 py-0.5 text-sm text-ink hover:border-line focus:border-brand focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => run(() => deleteMeetingTodo(t.id))}
                  aria-label="Delete to-do"
                  className="shrink-0 rounded p-1 text-muted-fg transition hover:text-red-600"
                >
                  <XIcon />
                </button>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2 pl-1">
                {canDelegate ? (
                  <Picker
                    buttonLabel={chosen ?? "Owner"}
                    searchPlaceholder="Who does it?"
                    side="down"
                    items={assignable.map((p) => ({ id: p.id, label: p.name }))}
                    onPick={(id) => save(t.id, { ...c, userId: id })}
                  />
                ) : (
                  (chosen ?? t.ownerName) && (
                    <span className="text-xs text-muted-fg">{chosen ?? t.ownerName}</span>
                  )
                )}
                <input
                  type="date"
                  value={c.due ?? ""}
                  onChange={(e) => save(t.id, { ...c, due: e.target.value || null })}
                  aria-label="Due date"
                  className="rounded-lg border border-line bg-surface px-2 py-1 text-xs text-ink focus:border-brand focus:outline-none"
                />
                {canDelegate && (
                  <button
                    type="button"
                    onClick={() => delegate(t.id)}
                    disabled={pending || !mayAssign.has(c.userId ?? "")}
                    className="rounded-lg bg-brand px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-brand-dark disabled:opacity-50"
                  >
                    Assign
                  </button>
                )}
                {canDelegate && !chosen && t.ownerName && (
                  <span className="text-xs text-muted-fg">Heard: {t.ownerName}</span>
                )}
              </div>
            </li>
          );
        })}

        {canEdit && (
          <li className="px-4 py-2">
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const title = draft.trim();
                if (!title) return;
                setDraft("");
                run(() => addMeetingTodo(meetingId, title));
              }}
            >
              <input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="Add a to-do"
                aria-label="Add a to-do"
                className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1 py-1 text-sm text-ink placeholder:text-muted-fg focus:border-brand focus:outline-none"
              />
              <button
                type="submit"
                disabled={!draft.trim() || pending}
                className="shrink-0 text-sm font-semibold text-brand disabled:opacity-40"
              >
                Add
              </button>
            </form>
          </li>
        )}
      </ul>
      {error && <p className="mt-2 text-xs text-red-600">{error}</p>}
      {canDelegate && open.length > 0 && (
        <p className="mt-2 text-xs text-muted-fg">
          Assigning makes it a weekly task on that person&apos;s dashboard and notifies them.
        </p>
      )}
    </section>
  );
}

function XIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}
