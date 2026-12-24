import type { ToolResult } from "@/lib/mcp/define";

/**
 * Card and account numbers somebody typed into ordinary text.
 *
 * The fields made for them are never returned: tools leave them out. But people
 * also write "send it to 8600 …" in a pay request's note, a report or a task,
 * and those words travel into notices and lists that tools do return. So every
 * answer is gone over once, in run.ts, whichever tool it came from.
 *
 * It is a net and not the rule: it knows a number by its shape, so a tool must
 * still never put a payout field in its answer.
 */
const HIDDEN = "[number hidden]";

/** Spaces of any width and every dash, as phones and word processors put them. */
const GAP = String.raw`(?:[^\S\r\n]?[\p{Pd}·.][^\S\r\n]?|[^\S\r\n])`;

/**
 * Four fours with something between them, and what may follow: Uzcard, Humo,
 * Visa, Mastercard. Nothing else looks like it but the middle of a UUID, which
 * goes on with a dash and more of itself.
 */
const CARD = new RegExp(
  `(?<!\\p{N})\\d{4}(?:${GAP}\\d{4}){3}(?:${GAP}\\d{3,4})?(?!\\p{N}|-?[0-9a-f]{4})`,
  "gu",
);

/**
 * With nothing between the digits it could be part of an id or of an address on
 * the web, which must stay as they are to be of use. The text is often JSON,
 * where the \n before a number is a letter and not the end of a line.
 */
const APART = String.raw`(?:(?<![A-Za-z0-9_/=.&%#-])|(?<=\\[nrt]))`;
const FROM_THE_REST = String.raw`(?![A-Za-z0-9_/=&%-])`;
/** Any number that long: a card, or a bank account, which is twenty digits here. */
const ACCOUNT = new RegExp(`${APART}\\d{16,34}${FROM_THE_REST}`, "gu");
const IBAN = new RegExp(
  `${APART}[A-Z]{2}\\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?${FROM_THE_REST}`,
  "gu",
);

/** ISO 7064: what makes two letters and some digits an IBAN and not a product code. */
function isIban(found: string): boolean {
  const text = found.replaceAll(" ", "");
  if (text.length < 15 || text.length > 34) return false;
  let rest = 0;
  for (const char of text.slice(4) + text.slice(0, 4))
    for (const digit of String(parseInt(char, 36)))
      rest = (rest * 10 + Number(digit)) % 97;
  return rest === 1;
}

export const withoutCards = (text: string): string =>
  text
    .replace(CARD, HIDDEN)
    .replace(ACCOUNT, HIDDEN)
    .replace(IBAN, (found) => (isIban(found) ? HIDDEN : found));

function inside(value: unknown): unknown {
  if (typeof value === "string") return withoutCards(value);
  if (Array.isArray(value)) return value.map(inside);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, one]) => [name, inside(one)]),
  );
}

/** The answer with those numbers hidden, in its text and in the copy of it for programs. */
export function hideCards(result: ToolResult): ToolResult {
  return {
    ...result,
    content: result.content.map((part) =>
      part.type === "text" ? { ...part, text: withoutCards(part.text) } : part,
    ),
    ...(result.structuredContent
      ? {
          structuredContent: inside(
            result.structuredContent,
          ) as ToolResult["structuredContent"],
        }
      : {}),
  };
}
