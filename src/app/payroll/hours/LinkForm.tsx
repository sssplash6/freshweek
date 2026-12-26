"use client";

import { useState, useTransition } from "react";
import { linkFreshlogEmail } from "./actions";

export function LinkForm({
  users,
}: {
  users: { id: string; label: string; freshlogEmail: string | null }[];
}) {
  const [userId, setUserId] = useState(users[0]?.id ?? "");
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [isPending, startTransition] = useTransition();
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={userId}
          onChange={(e) => setUserId(e.target.value)}
          className="min-w-0 rounded-lg border border-line px-2.5 py-1.5 text-sm text-ink focus:border-brand focus:outline-none"
        >
          {users.map((u) => (
            <option key={u.id} value={u.id}>
              {u.label}
              {u.freshlogEmail ? ` → ${u.freshlogEmail}` : ""}
            </option>
          ))}
        </select>
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="their Freshlog email (blank to clear)"
          className="min-w-52 flex-1 rounded-lg border border-line px-3 py-1.5 text-sm text-ink placeholder:text-muted-fg focus:border-brand focus:outline-none"
        />
        <button
          type="button"
          disabled={isPending || !userId}
          onClick={() =>
            startTransition(async () => {
              const res = await linkFreshlogEmail(userId, email);
              setMessage(res.ok ? { ok: true, text: "Saved." } : { ok: false, text: res.error });
            })
          }
          className="rounded-full bg-brand px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-brand-dark disabled:opacity-60"
        >
          Link
        </button>
      </div>
      {message && (
        <p className={`text-xs font-semibold ${message.ok ? "text-green-700" : "text-red-600"}`}>{message.text}</p>
      )}
    </div>
  );
}
