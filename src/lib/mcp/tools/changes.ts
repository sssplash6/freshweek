import type { ToolResult } from "@/lib/mcp/define";

/**
 * What a save moved, the old value beside the new.
 *
 * On the website the person sees the field before they change it. In a chat the
 * answer is all they get, so a save that only says "Saved." can't be checked, and
 * a wrong one can't be put right: nobody knows what stood there.
 */

type Value = string | number | boolean | null | undefined;

function show(value: Value): string {
  if (value === null || value === undefined || value === "") return "nothing";
  if (typeof value === "boolean") return value ? "yes" : "no";
  return typeof value === "string" ? `“${value}”` : String(value);
}

type Field = readonly [name: string, before: Value, after: Value];

/** One sentence for each that differs: "Deadline: 3 May before, 5 May now." */
export const whatChanged = (fields: readonly Field[]): string[] =>
  fields.flatMap(([name, before, after]) =>
    show(before) === show(after)
      ? []
      : [`${name}: ${show(before)} before, ${show(after)} now.`],
  );

/**
 * Whether mail goes out from here at all. Where it is switched off a send still
 * counts as a success, so an answer has to ask before it says "emailed".
 */
export const emailIsOn = () => Boolean(process.env.RESEND_API_KEY);

/** An answer with more lines under its first words, when it worked. */
export function withLines(
  result: ToolResult,
  lines: readonly string[],
): ToolResult {
  const [first, ...rest] = result.content;
  if (result.isError || first?.type !== "text" || lines.length === 0)
    return result;
  const text = [first.text, ...lines].join("\n");
  return {
    ...result,
    content: [{ type: "text", text }, ...rest],
    ...(result.structuredContent
      ? { structuredContent: { ...result.structuredContent, message: text } }
      : {}),
  };
}
