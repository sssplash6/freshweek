"use client";

import { ChevronIcon } from "@/app/dashboard/_components/icons";
import { useState } from "react";

/**
 * A collapsible admin section for the rolling logs (fines, late submissions,
 * feedback) that don't need to be open by default. Header shows a title + count
 * and a chevron; body is hidden until expanded. `defaultOpen` opens it on load.
 */
export function CollapsibleSection({
  title,
  count,
  defaultOpen = false,
  children,
}: {
  title: string;
  count: number;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="panel-flush">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="group flex w-full items-center gap-2 py-2 text-left transition hover:row-wash"
      >
        <ChevronIcon className={`h-3.5 w-3.5 shrink-0 text-muted-fg transition group-hover:text-ink ${
            open ? "rotate-90" : ""
          }`} />
        <span className="text-sm font-semibold text-ink">{title}</span>
        <span className="text-xs font-semibold tabular-nums text-muted-fg">
          {count}
        </span>
      </button>
      {open && <div className="rise-in border-t border-line py-2.5">{children}</div>}
    </div>
  );
}
