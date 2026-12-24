import * as z from "zod";

import type { ToolContext } from "@/lib/mcp/context";
import { PROGRAMS, tashkentHm, tashkentYmd } from "@/lib/marketing";
import { prisma } from "@/lib/prisma";

/** What the tools that write to the content plan share. */

/** Whoever works in the plan. A lead of another department may look and nothing more. */
export const worksInPlan = ({ facts }: ToolContext) => facts.isMarketing();

export const planTime = (what: string) =>
  z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Write the time as HH:MM, 24-hour.")
    .describe(`${what} HH:MM, 24-hour, Tashkent time.`);

export const program = z
  .enum(PROGRAMS)
  .nullable()
  .optional()
  .describe("The program it is for. null for none.");

export const planLink = (what: string) =>
  z.string().trim().min(1).max(2000).describe(`${what} A full https:// link.`);

/** The day and time a row is stored for, changed only where something was given. */
export const moment = (
  stored: Date,
  given: { date?: string; time?: string },
): { date: string; time: string } => ({
  date: given.date ?? tashkentYmd(stored),
  time: given.time ?? tashkentHm(stored),
});

/** Whether a call that is to change something names nothing to change. */
export const isEmpty = (given: object) =>
  Object.values(given).every((value) => value === undefined);

/** `undefined` keeps what is stored, `null` clears it. */
export const orStored = <T>(given: T | null | undefined, stored: T | null) =>
  given === undefined ? stored : given;

/** A title as the actions store it. */
export const asStored = (title: string) => title.trim().replace(/\s+/g, " ");

/** A field that `null` clears. Its words go on the outside, where an app looks for them. */
export const clearable = <T extends z.ZodType>(field: T) =>
  field
    .nullable()
    .optional()
    .describe(field.description ?? "");

/** What an edit answers when everything it names is so already. Nothing is saved then, and nobody told. */
export const NOTHING_NEW =
  "Nothing to change: it is like that already. Nobody was notified.";

export const whenWords = ({ date, time }: { date: string; time: string }) =>
  `${date} ${time}`;

/** The people behind some ids, by name. */
export async function namesFor(ids: readonly (string | null)[]) {
  const people = await prisma.user.findMany({
    where: { id: { in: ids.filter((one) => one !== null) } },
    select: { id: true, name: true, email: true },
  });
  const names = new Map(people.map((p) => [p.id, p.name ?? p.email]));
  return (id: string | null) => (id === null ? null : (names.get(id) ?? null));
}

/** Who heard of it. The actions tell everybody it concerns but whoever did it. */
export function notified(
  me: string,
  name: (id: string) => string | null,
  ids: readonly (string | null)[],
): string {
  const names = [...new Set(ids)].flatMap((one) =>
    one && one !== me ? [name(one) ?? "Somebody"] : [],
  );
  if (names.length === 0) return "Nobody else was notified.";
  return `${names.join(" and ")} ${names.length > 1 ? "were" : "was"} notified.`;
}
