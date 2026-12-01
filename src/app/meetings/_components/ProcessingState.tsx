"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { retryMeetingNote } from "../actions";

/**
 * "Writing the notes" (refreshes itself until they're ready) or "it failed"
 * with a Retry. A run cut short by a restart shows Retry once it's stale.
 */
export function ProcessingState({
  meetingId,
  failed,
  error,
  stale,
  canRetry,
}: {
  meetingId: string;
  failed: boolean;
  error: string | null;
  stale: boolean;
  canRetry: boolean;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [retryError, setRetryError] = useState<string | null>(null);
  const working = !failed && !stale;

  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => router.refresh(), 4000);
    return () => clearInterval(t);
  }, [working, router]);

  return (
    <div className="rounded-xl border border-line bg-surface p-6 text-center">
      {working ? (
        <>
          <span
            className="mx-auto block h-6 w-6 animate-spin rounded-full border-2 border-line border-t-brand"
            aria-hidden="true"
          />
          <p className="mt-3 text-sm font-semibold text-ink">Writing the notes...</p>
          <p className="mt-1 text-xs text-muted-fg">
            Usually under a minute. You can leave this page: you&apos;ll get a notification when
            they&apos;re ready.
          </p>
        </>
      ) : (
        <>
          <p className="text-sm font-semibold text-ink">
            {failed ? "The notes couldn't be written." : "This took too long and was interrupted."}
          </p>
          {error && <p className="mx-auto mt-1 max-w-md text-xs text-muted-fg">{error}</p>}
          {canRetry && (
            <button
              type="button"
              disabled={pending}
              onClick={() =>
                start(async () => {
                  setRetryError(null);
                  const res = await retryMeetingNote(meetingId);
                  if (!res.ok) setRetryError(res.error);
                })
              }
              className="mt-4 rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark disabled:opacity-50"
            >
              {pending ? "Retrying..." : "Retry"}
            </button>
          )}
          {retryError && <p className="mt-2 text-xs text-red-600">{retryError}</p>}
        </>
      )}
    </div>
  );
}
