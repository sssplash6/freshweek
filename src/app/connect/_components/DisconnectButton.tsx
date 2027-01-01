"use client";

import { useState, useTransition } from "react";
import { disconnectApp } from "../actions";

/** Ends one app's access, after asking once: connecting it again takes a sign-in. */
export function DisconnectButton({
  grantId,
  app,
}: {
  grantId: string;
  app: string;
}) {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  if (!asking) {
    return (
      <button
        type="button"
        onClick={() => setAsking(true)}
        aria-label={`Disconnect ${app}`}
        className="shrink-0 rounded-full border border-line px-3 py-1.5 text-xs font-medium text-muted-fg transition hover:bg-canvas hover:text-ink"
      >
        Disconnect
      </button>
    );
  }

  return (
    <div className="w-full rounded-lg bg-canvas px-3 py-2.5">
      <p className="text-xs text-muted-fg">
        It loses access at once. Nothing it did for you is undone.
      </p>
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          disabled={isPending}
          onClick={() =>
            startTransition(async () => {
              setError(null);
              try {
                const res = await disconnectApp(grantId);
                if (!res.ok) setError(res.error);
              } catch {
                setError("That didn't work. Try again.");
              }
            })
          }
          className="rounded-full bg-danger px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-danger-dark disabled:opacity-60"
        >
          {isPending ? "Disconnecting…" : "Yes, disconnect"}
        </button>
        <button
          type="button"
          disabled={isPending}
          onClick={() => setAsking(false)}
          className="rounded-full border border-line bg-surface px-3 py-1.5 text-xs font-medium text-muted-fg transition hover:text-ink disabled:opacity-60"
        >
          Keep it
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
