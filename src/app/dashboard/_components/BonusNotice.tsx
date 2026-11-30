"use client";

import { useState } from "react";
import { formatMoney } from "@/lib/penalties";
import { EyeIcon, EyeOffIcon } from "./icons";

type BonusRow = {
  id: string;
  amount: number;
  note: string | null;
  dateLabel: string;
};

/**
 * The signed-in user's own bonuses, shown on their dashboard next to fines.
 * Green-tinted (the positive counterpart of PenaltyNotice); lists each bonus
 * with its note and amount plus a running total. Tracked separately from fines.
 * Opaque tint, for the same reason as PenaltyNotice: a translucent one muddies
 * against the dark canvas.
 *
 * Hidden by default behind an eye button, like PenaltyNotice: plain component
 * state, so every load starts hidden again.
 */
export function BonusNotice({
  bonuses,
  total,
}: {
  bonuses: BonusRow[];
  total: number;
}) {
  const [shown, setShown] = useState(false);
  return (
    <div className="rounded-xl border border-green-200 bg-green-50 px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-semibold text-green-700">Bonuses</p>
        <div className="flex items-center gap-2">
          {shown ? (
            <p className="text-sm font-bold tabular-nums text-green-700">
              +{formatMoney(total)}
            </p>
          ) : (
            <p
              className="text-sm font-bold tracking-widest text-green-700/40"
              aria-label="Hidden"
            >
              ••••
            </p>
          )}
          <button
            type="button"
            onClick={() => setShown((v) => !v)}
            aria-label={shown ? "Hide bonuses" : "Show bonuses"}
            aria-pressed={shown}
            className="-m-1 rounded-md p-1 text-green-700/60 transition-colors hover:bg-green-100 hover:text-green-700"
          >
            {shown ? (
              <EyeOffIcon className="h-4 w-4" />
            ) : (
              <EyeIcon className="h-4 w-4" />
            )}
          </button>
        </div>
      </div>

      {shown && bonuses.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1">
          {bonuses.map((b) => (
            <li
              key={b.id}
              className="flex items-start gap-2 text-xs text-green-700/90"
            >
              <span className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full bg-green-500" />
              {/* Wraps: a bonus note is the reason someone was paid extra,
                  and half a sentence doesn't say why. */}
              <span className="min-w-0 flex-1 break-words">
                {b.note ?? "Bonus"}
                <span className="text-green-700/60"> · {b.dateLabel}</span>
              </span>
              <span className="shrink-0 font-semibold tabular-nums">
                +{formatMoney(b.amount)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
