// The small pieces both report cards are built from — a labelled block, a
// label/value row, an empty line, a signed delta and a tone chip. Kept in one
// place so the person card and the department card stay visually identical.

import { XIcon } from "@/app/dashboard/_components/icons";
import { Swatch, type Tone } from "./charts";

export type BandTone = "good" | "warn" | "bad";

export const TONE_TEXT: Record<BandTone, string> = {
  good: "text-green-700",
  warn: "text-amber-700",
  bad: "text-red-700",
};

const TONE_CHIP: Record<BandTone, string> = {
  good: "text-green-700",
  warn: "text-amber-700",
  bad: "text-red-700",
};

export function Block({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="panel">
      <h3 className="text-xs font-semibold text-muted-fg">
        {title}
      </h3>
      {note && <p className="mt-1 text-xs leading-snug text-muted-fg">{note}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

export function Row({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: BandTone;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="min-w-0 truncate text-muted-fg">{label}</dt>
      <dd
        className={`shrink-0 font-semibold tabular-nums ${
          tone ? TONE_TEXT[tone] : "text-ink"
        }`}
      >
        {value}
      </dd>
    </div>
  );
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-muted-fg">{children}</p>;
}

/** A tinted status chip — colour plus the word, never colour alone. */
export function ToneChip({
  tone,
  children,
}: {
  tone: BandTone;
  children: React.ReactNode;
}) {
  return (
    <span
      className={`flex shrink-0 items-center gap-1 text-xs font-semibold ${TONE_CHIP[tone]}`}
    >
      <Swatch tone={tone as Tone} />
      {children}
    </span>
  );
}

/** A signed delta against a benchmark — direction, not decoration. */
export function Delta({ value, suffix }: { value: number; suffix: string }) {
  const flat = value === 0;
  return (
    <span
      className={`text-[11px] font-semibold tabular-nums ${
        flat ? "text-muted-fg" : value > 0 ? "text-green-700" : "text-red-700"
      }`}
    >
      {flat ? "±0" : `${value > 0 ? "+" : "−"}${Math.abs(value)}`}
      <span className="font-normal text-muted-fg">{suffix}</span>
    </span>
  );
}

/** The dialog chrome both cards share: backdrop, panel, pinned header, scroll. */
export function CardShell({
  label,
  header,
  onClose,
  children,
}: {
  label: string;
  header: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <div
      className="overlay-in fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-scrim p-4 backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={label}
    >
      <div
        className="modal-in my-4 flex max-h-[88vh] w-full max-w-3xl flex-col rounded-2xl border border-line bg-surface shadow-xl"
        onClick={(ev) => ev.stopPropagation()}
      >
        <header className="flex shrink-0 items-start gap-4 border-b border-line p-5">
          {header}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="-mr-1 -mt-1 shrink-0 rounded-full p-1.5 text-muted-fg transition hover:bg-canvas hover:text-ink"
          >
            <XIcon className="h-4 w-4" />
          </button>
        </header>
        <div className="grid min-h-0 flex-1 gap-4 overflow-y-auto p-5 *:first:border-t-0 *:first:pt-0 sm:grid-cols-2 sm:*:nth-2:border-t-0 sm:*:nth-2:pt-0">
          {children}
        </div>
      </div>
    </div>
  );
}
