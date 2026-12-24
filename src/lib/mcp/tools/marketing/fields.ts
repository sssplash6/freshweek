import * as z from "zod";

import type { ToolContext } from "@/lib/mcp/context";
import { PROGRAMS, tashkentHm, tashkentYmd } from "@/lib/marketing";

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
