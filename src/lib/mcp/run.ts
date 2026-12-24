import * as z from "zod";

import { actAs } from "@/lib/acting-as";
import { recordCall, type Outcome } from "@/lib/mcp/audit";
import { hideCards } from "@/lib/mcp/cards";
import { SCOPE } from "@/lib/mcp/config";
import type { ToolContext } from "@/lib/mcp/context";
import {
  isUnsure,
  MAX_IMAGE_BYTES,
  NOT_FOUND,
  redirectTarget,
  refused,
  TURNED_AWAY,
  turnedAway,
  unsure,
  type AnyTool,
  type ToolResult,
} from "@/lib/mcp/define";
import { CALLS_PER_DAY, take } from "@/lib/mcp/limits";
import { safeError } from "@/lib/mcp/log";
import { once, repeatKey } from "@/lib/mcp/repeat";

/**
 * The one way a tool runs, whichever address and whichever protocol the call
 * came by. Everything true of every tool is here, so no tool file repeats it:
 *
 *   1. they are not calling faster than a person's assistant would;
 *   2. the connection may do this kind of thing, and the tool is this person's;
 *   3. the arguments are what the tool takes;
 *   4. a change already made is not made twice (repeat.ts);
 *   5. it runs AS the person: `auth()` answers with them, so the gates
 *      and the notices are the website's own;
 *   6. whatever escapes the tool becomes a sentence, never a stack;
 *   7. the answer has no card number in it and is short enough to be read;
 *   8. a row is kept of it (audit.ts).
 *
 * A change that is answered with an error was NOT made, unless the answer is
 * marked (`unsure` in define.ts). The staff bot tells people so in as many words.
 */
export async function runTool(
  tool: AnyTool,
  ctx: ToolContext,
  given: unknown,
  /** Why this way of calling it is wrong, when it is (compact.ts). It is refused here so that a row is kept. */
  { wrongWay }: { wrongWay?: string } = {},
): Promise<ToolResult> {
  const started = Date.now();
  const { result, outcome, args } = await answer(tool, ctx, given, wrongWay);
  // One row says somebody ran into the limit. A row for every call after it
  // would make the limit cost more than what it holds back.
  if (
    outcome === "LIMITED" &&
    !take("limitedRows", `${tool.kind}:${ctx.user.id}`)
  )
    return result;
  await recordCall({
    userId: ctx.user.id,
    grantId: ctx.grantId,
    clientHost: ctx.clientHost,
    tool: tool.name,
    kind: tool.kind,
    outcome,
    durationMs: Date.now() - started,
    args,
  });
  return result;
}

/** `args` once the tool's schema has read them, and not before: they go to the record. */
type Answer = { result: ToolResult; outcome: Outcome; args?: unknown };

const no = (message: string): Answer => ({
  result: refused(message),
  outcome: "REFUSED",
});
const limited = (message: string): Answer => ({
  result: refused(message),
  outcome: "LIMITED",
});

async function answer(
  tool: AnyTool,
  ctx: ToolContext,
  given: unknown,
  wrongWay?: string,
): Promise<Answer> {
  if (!take(tool.kind, ctx.user.id))
    return limited(
      "Too many calls in the last minute. Wait a minute, then go on.",
    );
  if (!take("day", ctx.user.id)) {
    return limited(
      `That is ${CALLS_PER_DAY.toLocaleString("en-US")} calls in a day, which is all one person gets. Go on tomorrow, or on the website.`,
    );
  }
  if (!allowedBy(tool, ctx.scopes)) return no(LOOK_ONLY);
  if (wrongWay) return no(wrongWay);

  let args: unknown;
  try {
    // Asked again, although the list left it out: a tool can be called by a name
    // the app remembers from before the person lost the right to it.
    if (!(await ctx.facts.approved()) && !OPEN_TO_PENDING.has(tool.name))
      return no(NOT_APPROVED);
    if (!(await actAs(ctx.user.id, async () => tool.available(ctx))))
      return no(NOT_YOURS);

    const { own, anyway, wrong } = splitRepeat(tool, withoutNuls(given));
    if (wrong) return no(wrong);
    const parsed = tool.input.safeParse(own);
    if (!parsed.success) return no(whatIsWrong(parsed.error));
    args = parsed.data;

    const work = () => actAs(ctx.user.id, () => tool.run(ctx, parsed.data));
    if (!guarded(tool)) {
      const result = await settled(tool, work);
      return {
        result: shortEnough(tool, result),
        outcome: result.isError ? "REFUSED" : "OK",
        args,
      };
    }
    const { result, repeated, ofForced } = await once(
      {
        userId: ctx.user.id,
        key: repeatKey(ctx.user.id, tool.name, parsed.data),
      },
      async () => shortEnough(tool, await settled(tool, work)),
      { anyway },
    );
    if (repeated && !result.isError)
      return { result: notTwice(result, ofForced), outcome: "REPEATED", args };
    return { result, outcome: result.isError ? "REFUSED" : "OK", args };
  } catch (error) {
    // The tool's name and where it broke, for whoever reads the log. Never the
    // arguments: they are what people wrote about each other, and `safeError`
    // drops the words of an error that quotes them.
    console.error(`[mcp] ${tool.name} failed: ${safeError(error)}`);
    return {
      result:
        tool.kind === "read" ? refused(READ_FAILED) : unsure(WRITE_FAILED),
      outcome: "ERROR",
      args,
    };
  }
}

export const LOOK_ONLY =
  'This connection can only look things up. To make changes, the person connects again and leaves "Make changes for me" ticked.';
export const NOT_YOURS = "Your account doesn't have this on FreshWeek.";
export const READ_FAILED =
  "Something went wrong, and nothing was read. Try again.";
export const WRITE_FAILED =
  "Something went wrong. Nothing was changed, or it may have been: check before trying again.";

export const NOT_APPROVED =
  "Your account is still waiting to be approved on FreshWeek, so there is nothing to use here yet.";

/**
 * Every tool needs an approved account, except these. The pages send somebody
 * who is still waiting to /pending and most actions never ask, so it is asked
 * here, once, for all of them.
 *
 * What is left is what /pending itself offers: how they stand, and which
 * department they mean to join. `request_department` is for nobody else, which
 * its own `available` says; `get_me` is so that an app can tell who it is.
 *
 * Nobody can connect an app before they are approved (`mayConnect` in
 * oauth/grants.ts), so today only somebody whose approval was taken back
 * afterwards would meet this list.
 */
export const OPEN_TO_PENDING: ReadonlySet<string> = new Set([
  "get_me",
  "list_departments",
  "request_department",
]);

/** Whether a connection with these scopes may use this tool at all. */
export function allowedBy(tool: AnyTool, scopes: readonly string[]): boolean {
  return (
    scopes.includes(SCOPE.READ) &&
    (tool.kind === "read" || scopes.includes(SCOPE.WRITE))
  );
}

/** Whether doing it twice is worse than doing it once, and nobody has said otherwise. */
export const guarded = (tool: AnyTool): boolean =>
  tool.kind !== "read" && !tool.idempotent;

/** The argument every guarded tool takes besides its own. */
export const ALLOW_REPEAT = "allow_repeat";
export const ALLOW_REPEAT_SCHEMA = {
  type: "boolean",
  description:
    "Leave out. An identical call within 90 seconds is answered with the first one's result instead of being done twice. Send true only when the person really does want the same thing done again.",
} as const;

/**
 * The arguments without the NUL characters that come along with text copied out
 * of a PDF. Postgres stores none and fails the whole write, which would be told
 * as "something went wrong" about a note with nothing visibly wrong in it. The
 * website takes them out of what is uploaded, too (lib/meetingNotes.ts).
 */
function withoutNuls(given: unknown): unknown {
  if (typeof given === "string") return given.replaceAll("\u0000", "");
  if (Array.isArray(given)) return given.map(withoutNuls);
  if (typeof given !== "object" || given === null) return given;
  return Object.fromEntries(
    Object.entries(given).map(([name, value]) => [name, withoutNuls(value)]),
  );
}

function splitRepeat(
  tool: AnyTool,
  given: unknown,
): { own: unknown; anyway: boolean; wrong?: string } {
  if (given === undefined || given === null) return { own: {}, anyway: false };
  if (
    !guarded(tool) ||
    typeof given !== "object" ||
    !Object.hasOwn(given, ALLOW_REPEAT)
  ) {
    return { own: given, anyway: false };
  }
  const { [ALLOW_REPEAT]: anyway, ...own } = given as Record<string, unknown>;
  if (anyway !== undefined && typeof anyway !== "boolean") {
    return {
      own,
      anyway: false,
      wrong: `${ALLOW_REPEAT}: send true or leave it out.`,
    };
  }
  return { own, anyway: anyway === true };
}

/** zod's list of what is wrong, one clause per argument, by the argument's name. */
function whatIsWrong(error: z.ZodError): string {
  const problems = error.issues.slice(0, 8).map((issue) => {
    const where = issue.path.map(String).join(".");
    return where ? `${where}: ${issue.message}` : issue.message;
  });
  return `Check the arguments. ${problems.join("; ")}`;
}

/**
 * Runs the tool, turning a redirect or a not-found that escaped it into words.
 * They are how the website's gates say no, and they throw. A tool whose action
 * redirects because it WORKED says so itself, with `actionRedirect`.
 *
 * None of the gates in front of an action answers with a not-found, only those of
 * the pages. So one that gets out of a change comes from something read along the
 * way, perhaps after the change was made, and nobody can say which.
 *
 * Card numbers are hidden here, before a change's answer is kept for its twin.
 */
async function settled(
  tool: AnyTool,
  work: () => Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    return hideCards(await work());
  } catch (error) {
    const target = redirectTarget(error);
    if (target !== null)
      return tool.kind === "read" ? refused(TURNED_AWAY) : turnedAway(target);
    if (isNotFound(error))
      return tool.kind === "read" ? refused(NOT_FOUND) : unsure(NOT_FOUND);
    throw error;
  }
}

/** Next's `notFound()`, by the digest it puts on the error; run.test.ts throws a real one against this. */
function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("digest" in error))
    return false;
  return String(error.digest).startsWith("NEXT_HTTP_ERROR_FALLBACK;404");
}

function notTwice(result: ToolResult, ofForced: boolean): ToolResult {
  const again = ofForced
    ? "If the person wants yet another one, wait a minute and a half and send it again."
    : `Send ${ALLOW_REPEAT}: true only if the person wants it done again.`;
  return {
    ...result,
    content: [
      {
        type: "text",
        text: `This was already done a moment ago with the same arguments, so it was not done twice. What follows is the first result. ${again}`,
      },
      ...result.content,
    ],
  };
}

/** Every client shows an answer of this size whole; past it one of them cuts it off without saying so. */
export const MAX_ANSWER_CHARS = 40_000;

/**
 * An answer too long to be read is not sent cut short: half a list reads as a
 * whole one. A read is refused with how to ask for less. A change has already
 * happened, so it must never come back as a refusal: it says that it worked.
 *
 * `structuredContent` says over again what the text says. When only the two
 * together are too long the copy is left out, and nothing is lost by it.
 */
function shortEnough(tool: AnyTool, result: ToolResult): ToolResult {
  // Its words are a sentence of ours, and without its mark it would say that nothing was changed.
  if (isUnsure(result)) return result;
  const chars = result.content.reduce(
    (sum, part) => sum + (part.type === "text" ? part.text.length : 0),
    0,
  );
  // Four characters of base64 for every three bytes.
  const bytes = result.content.reduce(
    (sum, part) =>
      sum + (part.type === "image" ? (part.data.length * 3) / 4 : 0),
    0,
  );
  if (chars > MAX_ANSWER_CHARS || bytes > MAX_IMAGE_BYTES + 2) {
    if (tool.kind !== "read" && !result.isError) {
      return {
        content: [
          {
            type: "text",
            text: "Done. The full answer was too long to send, so look the record up to see it.",
          },
        ],
      };
    }
    return refused(
      chars > MAX_ANSWER_CHARS
        ? `That answer is too long to send (${chars.toLocaleString("en-US")} characters, ${MAX_ANSWER_CHARS.toLocaleString("en-US")} at most). Ask for less: a smaller limit, a narrower filter or a shorter period.`
        : "That picture is too large to send here. The person can open it on the website.",
    );
  }
  if (
    !result.structuredContent ||
    chars + JSON.stringify(result.structuredContent).length <= MAX_ANSWER_CHARS
  )
    return result;
  return { ...result, structuredContent: undefined };
}
