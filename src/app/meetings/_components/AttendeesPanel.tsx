"use client";

import { useState, useTransition } from "react";
import { setMeetingAttendees } from "../actions";
import { AttendeePicker, type Person } from "./AttendeePicker";

/** The attendee list on a meeting's page; its recorder can change it any time. */
export function AttendeesPanel({
  meetingId,
  people,
  userIds: savedIds,
  emails: savedEmails,
  canEdit,
}: {
  meetingId: string;
  people: Person[];
  userIds: string[];
  emails: string[];
  canEdit: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [userIds, setUserIds] = useState(savedIds);
  const [emails, setEmails] = useState(savedEmails);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const byId = new Map(people.map((p) => [p.id, p.name]));
  const names = [...savedIds.map((id) => byId.get(id) ?? "Unknown"), ...savedEmails];

  function save() {
    setError(null);
    start(async () => {
      const res = await setMeetingAttendees(meetingId, userIds, emails);
      if (!res.ok) return setError(res.error);
      setEditing(false);
    });
  }

  if (!editing) {
    return (
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
        <span className="text-muted-fg">Attendees:</span>
        <span className="text-ink">{names.length > 0 ? names.join(", ") : "none added"}</span>
        {canEdit && (
          <button
            type="button"
            onClick={() => {
              setUserIds(savedIds);
              setEmails(savedEmails);
              setEditing(true);
            }}
            className="text-sm font-semibold text-brand hover:underline"
          >
            {names.length > 0 ? "Edit" : "Add"}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3 rounded-xl border border-line bg-surface p-4">
      <AttendeePicker
        people={people}
        userIds={userIds}
        emails={emails}
        onChange={(u, e) => {
          setUserIds(u);
          setEmails(e);
        }}
      />
      {error && <p className="text-xs text-red-600">{error}</p>}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="rounded-lg px-3 py-1.5 text-sm font-semibold text-muted-fg transition hover:text-ink"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={save}
          disabled={pending}
          className="rounded-lg bg-brand px-3.5 py-1.5 text-sm font-semibold text-white transition hover:bg-brand-dark disabled:opacity-50"
        >
          {pending ? "Saving..." : "Save attendees"}
        </button>
      </div>
    </div>
  );
}
