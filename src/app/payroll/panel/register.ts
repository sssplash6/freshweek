// One line of the accounting register, and the file it downloads as. Client-safe:
// pure mapping over serializable data.

import { formatCents, formatWhole } from "./figures";

/** The three columns finance records by hand — the only editable ones. */
export type SheetField = "amountUzs" | "amountSgdCents" | "wiseFeeCents";

/**
 * One line of the register. Everything the row displays is computed on the
 * server (dates in the company timezone, the payment-source label, the
 * department line) so this component only has to worry about the three
 * figures it can change and the arithmetic across them.
 */
export type SheetRow = {
  id: string;
  /** "19 Aug" — the Tashkent calendar day the request was filed. */
  dateLabel: string;
  /** The same day as "YYYY-MM-DD", for the CSV: a spreadsheet reads it as a date. */
  dateYmd: string;
  /** The full Tashkent stamp, on hover — two rows can share a day. */
  dateTitle: string;
  name: string;
  deptLine: string | null;
  amountUzs: number | null;
  amountSgdCents: number | null;
  wiseFeeCents: number | null;
  sourceLabel: string;
  baseSalary: number;
  bonusesTotal: number;
  finesTotal: number;
  netTotal: number;
};

/**
 * The columns, in the order the finance team's own monthly tab lists them.
 * One declaration drives both the table head and the CSV header, so the export
 * can never drift out of step with what is on screen.
 */
export const COLUMNS: { label: string; numeric?: boolean; width?: string }[] = [
  { label: "Date", width: "w-24" },
  // The identity column carries the most weight, so it gets the most room and
  // is the one the reader keeps in view when the table scrolls sideways.
  { label: "Item", width: "w-56" },
  { label: "Amount (UZS)", numeric: true, width: "w-36" },
  { label: "Amount (SGD)", numeric: true, width: "w-32" },
  { label: "Source", width: "w-32" },
  { label: "Salary (USD)", numeric: true, width: "w-24" },
  { label: "Bonus (USD)", numeric: true, width: "w-24" },
  { label: "Penalty (USD)", numeric: true, width: "w-24" },
  { label: "Wise Fee", numeric: true, width: "w-28" },
  { label: "Final Amount", numeric: true, width: "w-28" },
];

/** Placeholder for a figure finance hasn't recorded. Never a 0 — see the schema. */
export const BLANK = "—";

/** Which of the two units a field is stored in. Drives parsing and display. */
export const IS_CENTS: Record<SheetField, boolean> = {
  amountUzs: false,
  amountSgdCents: true,
  wiseFeeCents: true,
};

/** A stored integer as it should read on screen, in that field's own unit. */
export function displayFigure(
  value: number | null,
  field: SheetField,
  grouped = true,
): string {
  if (value === null) return grouped ? BLANK : "";
  return IS_CENTS[field]
    ? formatCents(value, grouped)
    : formatWhole(value, grouped);
}

/** One CSV field, quoted only when it has to be. */
function csvField(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** The register as a spreadsheet reads it. The rows alone: it adds them up itself. */
export function registerCsv(rows: readonly SheetRow[]): string {
  const lines = [COLUMNS.map((c) => csvField(c.label)).join(",")];
  for (const row of rows) {
    lines.push(
      [
        row.dateYmd,
        row.deptLine ? `${row.name} (${row.deptLine})` : row.name,
        displayFigure(row.amountUzs, "amountUzs", false),
        displayFigure(row.amountSgdCents, "amountSgdCents", false),
        row.sourceLabel,
        String(row.baseSalary),
        String(row.bonusesTotal),
        String(row.finesTotal),
        displayFigure(row.wiseFeeCents, "wiseFeeCents", false),
        String(row.netTotal),
      ]
        .map(csvField)
        .join(","),
    );
  }
  return lines.join("\r\n");
}
