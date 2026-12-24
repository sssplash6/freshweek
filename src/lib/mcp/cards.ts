import type { ToolResult } from "@/lib/mcp/define";

/**
 * Card and account numbers somebody typed into ordinary text.
 *
 * The fields made for them are never returned: tools leave them out. But people
 * also write "send it to 8600 …" in a pay request's note, a report or a task,
 * and those words travel into notices and lists that tools do return. So every
 * answer is gone over once, in run.ts, whichever tool it came from. And a change
 * that carries one in its own words is not made at all: those numbers go by the
 * website, in either direction.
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
 * the web, which must stay as they are to be of use. The text may be JSON,
 * where the \n before a number is a letter and not the end of a line.
 */
const APART = String.raw`(?:(?<![A-Za-z0-9_/=.&%#-])|(?<=\\[nrt]))`;
const FROM_THE_REST = String.raw`(?![A-Za-z0-9_/=&%-])`;
/** Any number that long: a card, or a bank account, which is twenty digits here. */
const ACCOUNT = new RegExp(`${APART}\\d{16,34}${FROM_THE_REST}`, "gu");
const IBAN = new RegExp(
  `${APART}[A-Z]{2}\\d{2}(?:[ -]?[A-Z0-9]{4}){2,7}(?:[ -]?[A-Z0-9]{1,3})?${FROM_THE_REST}`,
  "giu",
);

/** How long each country's IBAN is, by its two letters. In small letters only one of these is taken for one. */
const IBAN_LENGTH = new Map(
  "AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DK18 DO28 EE20 EG29 ES24 FI18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 MC27 MD24 ME22 MK19 MR27 MT31 NL18 NO15 PK24 PL28 PS29 PT25 QA29 RO24 RS22 SA24 SE24 SI19 SK24 SM27 TN24 TR26 UA29 VA22 VG24 XK20"
    .split(" ")
    .map((one) => [one.slice(0, 2), Number(one.slice(2))]),
);

/** ISO 7064: what makes two letters and some digits an IBAN and not a product code. */
function isIban(found: string): boolean {
  const text = found.replace(/[ -]/g, "").toUpperCase();
  if (text.length < 15 || text.length > 34) return false;
  if (
    found !== found.toUpperCase() &&
    IBAN_LENGTH.get(text.slice(0, 2)) !== text.length
  )
    return false;
  let rest = 0;
  for (const char of text.slice(4) + text.slice(0, 4))
    for (const digit of String(parseInt(char, 36)))
      rest = (rest * 10 + Number(digit)) % 97;
  return rest === 1;
}

/** The check digit every bank card ends in. */
function adds(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const digit = Number(digits[digits.length - 1 - i]);
    const twice = digit * 2;
    sum += i % 2 === 0 ? digit : twice > 9 ? twice - 9 : twice;
  }
  return sum % 10 === 0;
}

/** Uzcard and Humo, which are nothing else; the ones of the world, by their check digit too; an account here. */
const isNumber = (digits: string): boolean =>
  /^(?:8600|9860|5614)\d{12}$/.test(digits) ||
  /^202[0-2]\d{17}$/.test(digits) ||
  (/^(?:4\d{15}|4\d{18}|5[1-5]\d{14}|2[2-7]\d{14}|3[47]\d{13}|6[025]\d{14,17})$/.test(
    digits,
  ) &&
    adds(digits));

/** What is full of digits and must stay as it is to be of use: addresses, ids, days and times. */
const NOT_ONE =
  /https?:\/\/\S+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?/gi;

/** A digit of any script as ours ("٨", "８"), or null for what is none. */
function digitOf(char: string): string | null {
  const plain = char.normalize("NFKC");
  if (/^\d$/.test(plain)) return plain;
  if (!/^\p{Nd}$/u.test(char)) return null;
  // Every script has its ten in a row from nought up, so counting back finds the nought.
  let first = char.codePointAt(0)!;
  const at = first;
  while (/^\p{Nd}$/u.test(String.fromCodePoint(first - 1))) first--;
  return String((at - first) % 10);
}

/**
 * The same numbers however they were broken up: "8600/1234/…", one digit at a
 * time, over two lines, in other scripts, or with something invisible between.
 * Here the shape says little, so it has to be a card's number as well.
 */
function brokenUp(text: string): [from: number, to: number][] {
  const kept = [...text.matchAll(NOT_ONE)].map(
    (m) => [m.index, m.index + m[0].length] as const,
  );
  type Group = { digits: string; from: number; to: number; gap: number };
  const groups: Group[] = [];
  let gap = Infinity;
  let at = 0;
  for (const char of text) {
    const from = at;
    at += char.length;
    if (/[\p{Cf}\p{M}]/u.test(char)) continue;
    const digit = kept.some(([a, b]) => from >= a && from < b)
      ? null
      : digitOf(char);
    const last = groups.at(-1);
    if (digit !== null) {
      if (gap === 0 && last) {
        last.digits += digit;
        last.to = at;
      } else groups.push({ digits: digit, from, to: at, gap });
      gap = 0;
    } else gap += /[\s\p{Pd}·•.,:;/\\|_*'"()[\]]/u.test(char) ? 1 : Infinity;
  }
  const found: [number, number][] = [];
  for (let first = 0; first < groups.length; first++) {
    if (/[A-Za-z0-9_]/.test(text[groups[first].from - 1] ?? "")) continue;
    let digits = "";
    for (let next = first; next < groups.length; next++) {
      if (next > first && groups[next].gap > 3) break;
      digits += groups[next].digits;
      if (digits.length > 20) break;
      const parts = next - first + 1;
      if (
        isNumber(digits) &&
        // "4. 5. 6. … 13." is a list: people break a number into its digits, or into threes and more.
        (parts === digits.length || digits.length / parts >= 3) &&
        !/[A-Za-z0-9_]/.test(text[groups[next].to] ?? "")
      ) {
        found.push([groups[first].from, groups[next].to]);
        first = next;
        break;
      }
    }
  }
  return found;
}

export function withoutCards(text: string): string {
  const plain = text
    .replace(CARD, HIDDEN)
    .replace(ACCOUNT, HIDDEN)
    .replace(IBAN, (found) => (isIban(found) ? HIDDEN : found));
  let out = "";
  let at = 0;
  for (const [from, to] of brokenUp(plain)) {
    out += plain.slice(at, from) + HIDDEN;
    at = to;
  }
  return out + plain.slice(at);
}

function inside(value: unknown): unknown {
  if (typeof value === "string") return withoutCards(value);
  if (Array.isArray(value)) return value.map(inside);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, one]) => [name, inside(one)]),
  );
}

/**
 * Most answers are JSON, where a line break is a backslash and an n, and figures
 * stand side by side with commas between them. So each text in it is looked at
 * by itself, and no figure is.
 */
function hiddenIn(text: string): string {
  if (/^\s*[[{]/.test(text)) {
    try {
      return JSON.stringify(inside(JSON.parse(text)));
    } catch {
      // It only begins like it.
    }
  }
  return withoutCards(text);
}

/** The answer with those numbers hidden, in its text and in the copy of it for programs. */
export function hideCards(result: ToolResult): ToolResult {
  return {
    ...result,
    content: result.content.map((part) =>
      part.type === "text" ? { ...part, text: hiddenIn(part.text) } : part,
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

/** Which argument has such a number in it, by its name; null when none has. */
export function cardAmong(args: unknown): string | null {
  if (typeof args !== "object" || args === null) return null;
  const has = (value: unknown) =>
    JSON.stringify(inside(value)) !== JSON.stringify(value);
  return Object.entries(args).find(([, value]) => has(value))?.[0] ?? null;
}
