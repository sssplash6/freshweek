"use client";

import { useState, useTransition } from "react";
import { setAiAccess } from "../actions";

/** One person's AI access, saved as it is flipped. A refused flip goes back to what is saved. */
export function AiAccessSwitch({
  userId,
  name,
  on,
}: {
  userId: string;
  name: string;
  on: boolean;
}) {
  const [shown, setShown] = useState(on);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const flip = () => {
    // Not `disabled`, which would take the keyboard's place away from it.
    if (isPending) return;
    const next = !shown;
    setShown(next);
    setError(null);
    startTransition(async () => {
      let refusal: string | null;
      try {
        const res = await setAiAccess(userId, next);
        refusal = res.ok ? null : res.error;
      } catch {
        refusal = "That didn't work. Try again.";
      }
      if (refusal === null) return;
      setShown(!next);
      setError(refusal);
    });
  };

  return (
    <span className="flex flex-col items-end gap-1">
      <button
        type="button"
        role="switch"
        aria-checked={shown}
        aria-label={`Claude and ChatGPT for ${name}`}
        aria-disabled={isPending}
        onClick={flip}
        className={`relative h-6 w-11 shrink-0 rounded-full transition after:absolute after:-inset-2.5 aria-disabled:opacity-60 ${
          shown ? "bg-brand" : "bg-muted-fg/50"
        }`}
      >
        <span
          aria-hidden="true"
          className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${
            shown ? "translate-x-5" : ""
          }`}
        />
      </button>
      {error && (
        <span role="alert" className="text-right text-xs text-red-600">
          {error}
        </span>
      )}
    </span>
  );
}
