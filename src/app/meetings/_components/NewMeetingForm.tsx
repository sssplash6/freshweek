"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createMeetingNote } from "../actions";
import { AttendeePicker, type Person } from "./AttendeePicker";

/**
 * Step one of a meeting: an optional title and who is present. The recorder
 * starts on the list (they're there, and the notes go to them too); they can
 * take themselves off, and still manage the meeting either way.
 */
export function NewMeetingForm({ people, me }: { people: Person[]; me: string }) {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [userIds, setUserIds] = useState<string[]>(() =>
    people.some((p) => p.id === me) ? [me] : [],
  );
  const [emails, setEmails] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function next() {
    setError(null);
    start(async () => {
      const res = await createMeetingNote({ title, userIds, emails });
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

      {error && <p className="text-sm text-red-600">{error}</p>}

      <div className="flex justify-end">
        <button
          type="button"
          onClick={next}
          disabled={pending}
          className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark disabled:cursor-not-allowed disabled:opacity-50"
        >
          {pending ? "Setting up..." : "Continue to recording"}
        </button>
      </div>
    </div>
  );
}
