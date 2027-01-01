import * as z from "zod";

import { toYmd } from "@/lib/dates";
import { mcpOrigin } from "@/lib/mcp/config";
import type { ToolContext } from "@/lib/mcp/context";

/**
 * What a tool is, and the few ways one can answer.
 *
 * A tool file says what the tool does and calls the website's own function for
 * it. Everything that is true of every tool (who is asking, the scope, the
 * repeat guard, the audit row, a crash) is `runTool`'s in run.ts, so a tool
 * file never repeats it and cannot forget it.
 */

/** destructive: deletes, revokes, replaces, moves money, lets somebody in or shows them more, or cannot be undone. */
export type ToolKind = "read" | "write" | "destructive";

export type ToolDef<I extends z.ZodObject = z.ZodObject> = {
  /** `^[a-z][a-z0-9_]{2,63}$` */
  name: string;
  /** "Add a goal" */
  title: string;
  /** Under 1000 characters: what it does, units, rules a caller must know, side effects ("notifies the person"). */
  description: string;
  /** "goals" */
  group: string;
  /** Words people ask for it by that are in none of the above: "salary". Only `find_tools` reads them. */
  keywords?: string;
  kind: ToolKind;
  /** Writes only. Doing it twice is the same as once. False, the default, turns the repeat guard on. */
  idempotent?: boolean;
  /** It emails or messages people, or calls an outside service. */
  openWorld?: boolean;
  /** `z.object({...}).strict()`, every field `.describe()`d. */
  input: I;
  /** Whether this person could EVER use it; decides the list. Not the permission check, which is the tool's own. */
  available: (ctx: ToolContext) => boolean | Promise<boolean>;
  run: (ctx: ToolContext, input: z.output<I>) => Promise<ToolResult>;
};

/** Any tool, for a list of them: what `run` takes differs with each one's `input`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = ToolDef<any>;

export function defineTool<I extends z.ZodObject>(def: ToolDef<I>): ToolDef<I> {
  return def;
}

/* ------------------------------------------------------------------ *
 * Answers
 * ------------------------------------------------------------------ */

type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type ToolResult = {
  content: Content[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const text = (words: string): Content => ({ type: "text", text: words });

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Tashkent is five hours ahead, and has no summer time (lib/dates.ts). */
const TASHKENT_AHEAD_MS = 5 * 60 * 60 * 1000;

/**
 * A moment as the clock in Tashkent shows it: "2026-12-24T15:00+05:00". The
 * instructions say every time is Tashkent's, and one written as "10:00Z" would be
 * read out five hours early. An exact one (a version to send back) is text by then.
 */
function tashkent(this: unknown, key: string, value: unknown): unknown {
  const raw: unknown = (this as Record<string, unknown>)[key];
  if (!(raw instanceof Date) || Number.isNaN(raw.getTime())) return value;
  const there = new Date(raw.getTime() + TASHKENT_AHEAD_MS);
  return `${there.toISOString().slice(0, 16)}+05:00`;
}

/** What was asked for, as JSON. `note` is for the reader: "20 of 143. Ask again with offset 20." */
export function data(value: unknown, note?: string): ToolResult {
  const json = JSON.stringify(value, tashkent) ?? "null";
  // Read back, so both halves of the answer say the same: a Date is text in one
  // and must not be an object in the other.
  const plain: unknown = JSON.parse(json);
  return {
    content: note ? [text(json), text(note)] : [text(json)],
    ...(isObject(plain) ? { structuredContent: plain } : {}),
  };
}

/** A write that worked, in the website's own words. */
export function done(message: string, value?: unknown): ToolResult {
  if (value === undefined) return { content: [text(message)] };
  const answer = data(value);
  return {
    content: [text(message), ...answer.content],
    ...(answer.structuredContent
      ? { structuredContent: { message, ...answer.structuredContent } }
      : {}),
  };
}

/** Not done, in words the person can act on. `field` names the argument that is wrong. */
export function refused(message: string, field?: string): ToolResult {
  return {
    isError: true,
    content: [text(field ? `${field}: ${message}` : message)],
  };
}

/**
 * A change that broke off, or may have gone through although it looks like a no.
 *
 * An app reads the mark and not the words: with it the person is told to look
 * before trying again. Any other refusal of a change is a promise that nothing
 * was changed, so a tool that got halfway answers with this.
 */
export function unsure(message: string): ToolResult {
  return { ...refused(message), structuredContent: { outcome: "unknown" } };
}

export const isUnsure = (result: ToolResult): boolean =>
  result.isError === true && result.structuredContent?.outcome === "unknown";

/** What one answer may carry in pictures. The apps cut off or refuse more than this, and it is sent as text a third longer. */
export const MAX_IMAGE_BYTES = 1_000_000;

/** A small picture. Over `MAX_IMAGE_BYTES`, answer with `link` to it instead: the whole answer would be refused. */
export function image(
  bytes: Uint8Array,
  mimeType: string,
  note?: string,
): ToolResult {
  const picture: Content = {
    type: "image",
    data: Buffer.from(bytes).toString("base64"),
    mimeType,
  };
  return { content: note ? [picture, text(note)] : [picture] };
}

/**
 * An address on this site for the person to open, signed in as they are. Takes a
 * path ("/meetings/x") or a whole address. Never another site's: a link in an
 * answer is one the person is about to trust.
 */
export function link(url: string, note: string): ToolResult {
  const address = siteUrl(url);
  return {
    content: [text(`${note}\n${address}`)],
    structuredContent: { note, url: address },
  };
}

/** `path` as a whole address on this site. */
export function siteUrl(path: string): string {
  const address = new URL(path, mcpOrigin());
  if (address.origin !== mcpOrigin())
    throw new Error(`Not an address on this site: ${path}`);
  return address.href;
}

/** The one answer for "not yours" and "does not exist", so it cannot be used to find out which. */
export const NOT_FOUND = "There's nothing with that id that you can see.";

/* ------------------------------------------------------------------ *
 * Calling the website's own actions
 * ------------------------------------------------------------------ */

/**
 * The FormData an action takes. `undefined` and `null` are left out, `true` is
 * "on" as a ticked box sends it, `false` is left out as an unticked one is, and a
 * list repeats its name.
 */
export function formOf(
  fields: Record<
    string,
    string | number | boolean | Blob | readonly string[] | null | undefined
  >,
): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === false) continue;
    if (value === true) form.set(name, "on");
    else if (value instanceof Blob) form.set(name, value);
    else if (typeof value === "object")
      for (const item of value) form.append(name, item);
    else form.set(name, String(value));
  }
  return form;
}

/**
 * What a server action here answers with. Most say `ok` (lib/actionResult.ts);
 * the two behind a `useActionState` form say `error`, null when it worked.
 */
export type ActionState =
  { ok: true } | { ok: false; error: string } | { error: string | null };

/**
 * An action's own result as the tool's answer: its refusal in its own words, or
 * `worked`. The actions here say only THAT it worked, never what happened, so
 * the tool has to: name what changed, read back from the database if need be.
 *
 * Whatever else an action returns is for the website's form and stays here. A
 * tool that needs the id of what it made reads it off the action's result.
 */
export async function fromActionState(
  state: ActionState,
  worked: string | (() => ToolResult | Promise<ToolResult>),
): Promise<ToolResult> {
  const error = "error" in state ? state.error : null;
  if (error !== null) return refused(error);
  // `ok: false` always comes with its reason; without one nobody said what happened.
  if ("ok" in state && !state.ok) {
    throw new Error("An action refused without saying why.");
  }
  return typeof worked === "string" ? done(worked) : worked();
}

/**
 * For an action that THROWS its refusals, as the older ones here do: "Goal not
 * found" is an `Error` like any crash, and on the website both end at the error
 * page. An AI app has to be told which it was.
 *
 * So the tool lists the sentences its action refuses with, letter for letter.
 * One of those is passed on as a refusal. Anything else is a fault: it goes on
 * up to `runTool`, which logs it and answers that something went wrong, because
 * the message of an error nobody expected can quote what somebody wrote.
 */
export async function fromThrowing<T>(
  run: () => Promise<T>,
  {
    refusals,
    worked,
  }: {
    refusals: readonly string[];
    worked: string | ((result: T) => ToolResult | Promise<ToolResult>);
  },
): Promise<ToolResult> {
  let result: T;
  try {
    result = await run();
  } catch (error) {
    if (error instanceof Error && refusals.includes(error.message)) {
      return refused(error.message);
    }
    throw error;
  }
  return typeof worked === "string" ? done(worked) : worked(result);
}

/**
 * Where a thrown `redirect()` was going, or null when it is something else.
 * Next puts it in the error's digest: "NEXT_REDIRECT;push;/dashboard;307;".
 */
export function redirectTarget(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("digest" in error)) {
    return null;
  }
  const parts = String(error.digest).split(";");
  if (parts[0] !== "NEXT_REDIRECT") return null;
  // The address may hold a semicolon of its own, so it is what is left between
  // the two at the front and the two at the end.
  return parts.slice(2, -2).join(";");
}

/**
 * For an action that ends in `redirect()` when it works: Next's redirect throws,
 * so that throw is the success.
 *
 * But a gate that turns somebody away redirects as well, to /signin or /pending,
 * and reading that as success would tell a person something was deleted
 * that was not. So the tool says which address means it worked: a path, matched
 * whole or, ending in "/", as what comes before the id of the thing just made.
 * `worked` is given that id. Any other address is a refusal, and one that no gate
 * sends people to is marked as `unsure`.
 */
export async function actionRedirect(
  run: () => Promise<ActionState>,
  success: {
    to: string | readonly string[];
    worked: (id: string | null) => ToolResult | Promise<ToolResult>;
  },
): Promise<ToolResult> {
  let state: ActionState;
  try {
    state = await run();
  } catch (error) {
    const target = redirectTarget(error);
    if (target === null) throw error;
    const path = new URL(target, mcpOrigin()).pathname;
    for (const to of typeof success.to === "string"
      ? [success.to]
      : success.to) {
      if (path === to && !(to.length > 1 && to.endsWith("/")))
        return success.worked(null);
      const id =
        to.length > 1 && to.endsWith("/") && path.startsWith(to)
          ? path.slice(to.length)
          : "";
      if (id && !id.includes("/"))
        return success.worked(decodeURIComponent(id));
    }
    return turnedAway(target);
  }
  return fromActionState(state, () => {
    throw new Error("An action that ends in a redirect finished without one.");
  });
}

/**
 * Where the gates send somebody: to sign in, to wait, to finish signing up. Not
 * the dashboard, though pages send people there who may not see them: no tool
 * opens a page, and it is where the setup form goes once it is saved.
 */
const GATES = new Set(["/signin", "/pending", "/onboarding"]);

/**
 * The answer to a change that was sent to `target`, which nobody said means it
 * worked. A gate stands before the work, so its address means nothing was done.
 * Any other is where an action goes when it is finished. The few actions that
 * finish at one of the gates' addresses need a tool that says so, with
 * `actionRedirect`; define.test.ts has the list of them.
 */
export function turnedAway(target: string): ToolResult {
  return GATES.has(new URL(target, mcpOrigin()).pathname)
    ? refused(TURNED_AWAY)
    : unsure(TURNED_AWAY);
}

/** For a gate that sent the person somewhere else instead of answering. */
export const TURNED_AWAY = "Your account can't do that on FreshWeek.";

/* ------------------------------------------------------------------ *
 * Fields more than one tool takes
 * ------------------------------------------------------------------ */

/** The id of something, from another tool's answer. */
export const id = (what: string) =>
  z.string().trim().min(1).max(64).describe(what);

/** A day that exists, as YYYY-MM-DD. `new Date` would turn 31 February into 3 March without a word. */
export const day = (what: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Write the date as YYYY-MM-DD.")
    .refine((value) => {
      const at = new Date(`${value}T00:00:00.000Z`);
      return !Number.isNaN(at.getTime()) && toYmd(at) === value;
    }, "There is no such day.")
    .describe(`${what} YYYY-MM-DD.`);

/** Where a list starts and how much of it to send. */
export const paging = (most: number, usual: number) => ({
  limit: z
    .number()
    .int()
    .min(1)
    .max(most)
    .default(usual)
    .describe(`How many to return, 1 to ${most}.`),
  offset: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe("How many to skip, to read on from an earlier answer."),
});

/** One page of a list held in memory, and the words that say how to get the next. */
export function pageOf<T>(
  rows: readonly T[],
  { limit, offset }: { limit: number; offset: number },
): { items: T[]; total: number; next_offset: number | null } {
  const items = rows.slice(offset, offset + limit);
  const end = offset + items.length;
  return {
    items,
    total: rows.length,
    next_offset: items.length > 0 && end < rows.length ? end : null,
  };
}
