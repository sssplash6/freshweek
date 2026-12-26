"use client";

import { useState } from "react";
import { Picker } from "@/app/_components/Picker";
import { isEmail } from "@/lib/meetingNotes";

export type Person = { id: string; name: string; email: string | null };

/**
 * Who is in the meeting: people on the platform (searchable picker) and
 * guests by email. Controlled; both lists may stay empty.
 */
export function AttendeePicker({
  people,
  userIds,
  emails,
  onChange,
}: {
  people: Person[];
  userIds: string[];
  emails: string[];
  onChange: (userIds: string[], emails: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const byId = new Map(people.map((p) => [p.id, p]));
  const chosen = new Set(userIds);

  function addGuest() {
    const email = draft.trim().toLowerCase();
    if (!email) return;
    if (!isEmail(email)) {
      setError("That doesn't look like an email address.");
      return;
    }
    // Someone already on the platform is added as themselves.
    const member = people.find((p) => p.email?.toLowerCase() === email);
    if (member) {
      if (!chosen.has(member.id)) onChange([...userIds, member.id], emails);
    } else if (!emails.includes(email)) {
      onChange(userIds, [...emails, email]);
    }
    setDraft("");
    setError(null);
  }

  return (
    <div className="space-y-3">
      {userIds.length + emails.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {userIds.map((id) => (
            <Chip
              key={id}
              label={byId.get(id)?.name ?? "Unknown"}
              onRemove={() => onChange(userIds.filter((u) => u !== id), emails)}
            />
          ))}
          {emails.map((e) => (
            <Chip
              key={e}
              label={e}
              guest
              onRemove={() => onChange(userIds, emails.filter((x) => x !== e))}
            />
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Picker
          buttonLabel="Add people"
          searchPlaceholder="Search the team"
          side="down"
          items={people
            .filter((p) => !chosen.has(p.id))
            .map((p) => ({ id: p.id, label: p.name }))}
          onPick={(id) => onChange([...userIds, id], emails)}
        />
        <form
          className="flex min-w-0 flex-1 items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            addGuest();
          }}
        >
          <input
            type="email"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setError(null);
            }}
            placeholder="Guest email"
            aria-label="Guest email"
            className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm text-ink placeholder:text-muted-fg focus:border-brand focus:outline-none"
          />
          <button
            type="submit"
            disabled={!draft.trim()}
            className="shrink-0 rounded-full border border-line px-3 py-1.5 text-sm font-semibold text-brand transition hover:bg-canvas disabled:opacity-50"
          >
            Add guest
          </button>
        </form>
      </div>
      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
}

function Chip({
  label,
  guest,
  onRemove,
}: {
  label: string;
  guest?: boolean;
  onRemove: () => void;
}) {
  return (
    <li className="inline-flex items-center gap-1 rounded-full border border-line bg-canvas py-0.5 pl-2.5 pr-1 text-xs text-ink">
      {label}
      {guest && <span className="text-muted-fg">(guest)</span>}
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove ${label}`}
        className="flex h-5 w-5 items-center justify-center rounded-full text-muted-fg transition hover:bg-line hover:text-ink"
      >
        <svg viewBox="0 0 24 24" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </li>
  );
}
