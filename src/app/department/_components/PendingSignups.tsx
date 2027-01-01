"use client";

import { useState, useTransition } from "react";
import { approveSignup, rejectSignup } from "../actions";

export type PendingSignup = {
  id: string;
  name: string;
  email: string | null;
  emoji: string;
  bg: string;
  joinedLabel: string;
  /** The department they named on /pending; null when they never answered. */
  department: string | null;
};

/**
 * Sign-ups waiting to be let in — shown to department leads (their panel) and
 * admins (team overview). Approve opens the door; Remove deletes the account
 * (they can always sign up again, which files a fresh request) and is shown
 * to admins only — see rejectSignup for why leads don't get it.
 */
export function PendingSignups({
  signups,
  canRemove,
}: {
  signups: PendingSignup[];
  canRemove: boolean;
}) {
  if (signups.length === 0) return null;
  return (
    <section className="card">
      <div className="flex items-baseline gap-2 border-b border-line pb-2.5">
        <h2 className="sec-title">Waiting for approval</h2>
        <span className="text-xs font-semibold tabular-nums text-amber-800">
          {signups.length}
        </span>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-fg">
          new sign-ups — they can&rsquo;t use the platform until someone lets
          them in
        </span>
      </div>
      <ul className="flex flex-col">
        {signups.map((s) => (
          <SignupRow key={s.id} signup={s} canRemove={canRemove} />
        ))}
      </ul>
    </section>
  );
}

function SignupRow({
  signup: s,
  canRemove,
}: {
  signup: PendingSignup;
  canRemove: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  function run(fn: () => Promise<void>) {
    setError(null);
    startTransition(async () => {
      try {
        await fn();
      } catch (e) {
        setError(e instanceof Error ? e.message : "That didn't work.");
      }
    });
  }

  return (
    <li className="flex flex-wrap items-center gap-3 border-b border-line py-2 last:border-b-0">
      <span
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-lg ${s.bg}`}
        aria-hidden="true"
      >
        {s.emoji}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold text-ink">{s.name}</p>
        <p className="truncate text-xs text-muted-fg">
          {[s.email, `signed up ${s.joinedLabel}`].filter(Boolean).join(" · ")}
        </p>
        {/* The department is the whole reason a reviewer can act: without it
            this row is a stranger's email address. Called out rather than
            appended to the line above, including when it is missing. */}
        <p className="truncate text-xs font-semibold text-ink">
          {s.department ?? "No department named yet"}
        </p>
        {error && <p className="text-xs text-red-600">{error}</p>}
      </div>

      <div className="flex shrink-0 items-center gap-2 max-sm:w-full max-sm:pl-12">
        <button
          type="button"
          disabled={isPending}
          onClick={() => run(() => approveSignup(s.id))}
          className="shrink-0 whitespace-nowrap rounded-full bg-brand px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-brand-dark disabled:opacity-50"
        >
          {isPending ? "…" : "Approve"}
        </button>
        {!canRemove ? null : confirming ? (
          <span className="flex items-center gap-1 text-xs">
            <button
              type="button"
              disabled={isPending}
              onClick={() => run(() => rejectSignup(s.id))}
              className="whitespace-nowrap rounded-full bg-danger px-2.5 py-1 font-medium text-white transition hover:bg-danger-dark disabled:opacity-50"
            >
              {isPending ? "Removing…" : "Remove account"}
            </button>
            <button
              type="button"
              disabled={isPending}
              onClick={() => setConfirming(false)}
              className="rounded-full px-2 py-1 text-muted-fg transition hover:bg-canvas"
            >
              Cancel
            </button>
          </span>
        ) : (
          <button
            type="button"
            disabled={isPending}
            onClick={() => setConfirming(true)}
            className="shrink-0 whitespace-nowrap rounded-full border border-red-200 px-3 py-1.5 text-sm font-medium text-red-600 transition hover:bg-red-50 disabled:opacity-50"
          >
            Remove
          </button>
        )}
      </div>
    </li>
  );
}
