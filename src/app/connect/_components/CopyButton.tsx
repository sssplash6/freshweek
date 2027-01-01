"use client";

import { useState } from "react";

/** Copies `value`, for something whose whole point is to be pasted elsewhere. */
export function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          // Clipboard blocked: the value is beside the button to select by hand.
        }
      }}
      className="shrink-0 rounded-full bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark"
    >
      <span aria-live="polite">{copied ? "Copied" : label}</span>
    </button>
  );
}
