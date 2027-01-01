// Client-safe: what the team directory is made of, how a search narrows it, and
// the spreadsheet of it.

import { COMPANY_TIME_ZONE } from "@/lib/dates";
import { ROLE_LABEL } from "@/lib/team";
import { buildXlsx, type XlsxColumn } from "@/lib/xlsx";

/**
 * One person as the directory shows them: already shaped by the page, so the
 * two layouts below and the search over them all read the same list.
 */
export type TeamRow = {
  id: string;
  name: string | null;
  isYou: boolean;
  emoji: string;
  bg: string;
  department: string | null;
  lead: boolean;
  email: string | null;
  workPhone: string | null;
  telegram: string | null;
  linkedin: string | null;
  instagram: string | null;
  birthdayLabel: string | null;
};

/** The words of a search. */
export function searchTerms(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Every field a person is listed by, flattened into one lowercase string, so a
 * search reaches a department, a handle or a phone number — not just a name.
 * Whoever you're looking for, you can type what you remember of them.
 *
 * Terms match independently, so "marketing lead" narrows by both rather than
 * hunting for that exact phrase inside a single field.
 */
export function searchTeam(rows: TeamRow[], query: string): TeamRow[] {
  const terms = searchTerms(query);
  return rows.filter((r) => {
    const haystack = [
      r.name,
      r.department,
      r.lead ? ROLE_LABEL.LEAD : ROLE_LABEL.MEMBER,
      r.email,
      r.workPhone,
      r.telegram,
      r.linkedin,
      r.instagram,
      r.birthdayLabel,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return terms.every((t) => haystack.includes(t));
  });
}

/**
 * The roster as a spreadsheet: how to reach someone, and nothing else. The
 * social handles and birthdays the page carries are deliberately left behind —
 * an exported file gets mailed around and outlives the roster it came from, so
 * the personal columns stay on the page, where they're only ever seen by
 * someone signed in and current.
 */
const EXPORT_COLUMNS: XlsxColumn[] = [
  { header: "Name", width: 24 },
  { header: "Department", width: 30 },
  { header: "Role", width: 12 },
  { header: "Email", width: 30 },
  { header: "Work phone", width: 18 },
  { header: "Telegram", width: 18 },
];

/**
 * Empty cells stay empty rather than taking the table's em dash, which a
 * spreadsheet would treat as a value.
 */
export function teamWorkbook(rows: TeamRow[]): Blob {
  return buildXlsx({
    sheetName: "Team",
    columns: EXPORT_COLUMNS,
    rows: rows.map((r) => [
      r.name ?? "",
      r.department ?? "",
      r.lead ? ROLE_LABEL.LEAD : ROLE_LABEL.MEMBER,
      r.email ?? "",
      r.workPhone ?? "",
      r.telegram ? `@${r.telegram}` : "",
    ]),
  });
}

export function teamWorkbookName(): string {
  const today = new Date().toLocaleDateString("en-CA", {
    timeZone: COMPANY_TIME_ZONE,
  });
  return `team-${today}.xlsx`;
}
