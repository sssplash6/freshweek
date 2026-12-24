// Server-only.

import { createHash } from "node:crypto";

import { refused, type ToolResult } from "@/lib/mcp/define";
import { safeError } from "@/lib/mcp/log";
import { changedAfter } from "@/lib/mcp/turns";
import { prisma } from "@/lib/prisma";
import type { McpAnswer } from "@/generated/prisma/client";

/**
 * Keeps one request from being done twice.
 *
 * An AI app that hears nothing back sends the same call again, and so does a
 * model that is not sure it worked: the same person is then fined twice for one
 * late morning. So the same person, tool and arguments, while the first is
 * still running or within 90 seconds of it working, get the FIRST answer again.
 *
 * Only a success is kept. A refusal changed nothing, so asking again after
 * fixing something elsewhere has to run.
 *
 * In the database, because this app may run as several instances and the second
 * request can reach another one. A row says somebody has begun, and later what
 * they were answered. That answer is whatever the tool said, so it rests in the
 * table for those 90 seconds, until the next guarded call sweeps it out.
 */
export const REPEAT_WINDOW_MS = 90 * 1000;

/**
 * How long a twin waits for the first to finish. Shorter than the apps wait for
 * an answer, so the person is told something and not left with a timeout.
 */
const PATIENCE_MS = 40 * 1000;
const LOOK_EVERY_MS = 200;

/**
 * Still running after this, it is not: the instance doing it was stopped. Longer
 * than any of the apps waits, so what is left by then is nobody's.
 */
const ABANDONED_MS = 5 * 60 * 1000;

/** Namespace for the advisory lock that lets one twin at a time look and begin. */
const REPEAT_LOCK_NS = 5_207_885;

export const NOT_FINISHED =
  "The same request was already sent, and it hasn't finished. Look whether it was done before sending it again. If it wasn't, it can be sent again five minutes after the first.";

/** The same for `{a, b}` and `{b, a}`: a model does not keep its arguments in order. */
export function repeatKey(userId: string, tool: string, args: unknown): string {
  // Hashed, so that what somebody wrote is not lying in the key as well.
  return createHash("sha256")
    .update(JSON.stringify([userId, tool, sorted(args)]))
    .digest("hex");
}

/**
 * Lists and plain objects only, with a date as its text. Anything else a schema
 * may make (a Map, a File) has nothing to list, so two different ones would
 * look alike and the second would be reported as done when it was not.
 */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof Date) return value.toISOString();
  const shape = Object.getPrototypeOf(value);
  if (shape !== Object.prototype && shape !== null) {
    throw new Error(
      `The repeat guard can't compare a ${value.constructor.name}. Have the tool's schema give text.`,
    );
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, sorted(v)]),
  );
}

type Options = {
  anyway?: boolean;
  clock?: () => number;
  patienceMs?: number;
  /** When the request came in, which may be well before its turn. */
  sentAt?: number;
};

type Answered = {
  result: ToolResult;
  /** The answer is a twin's, and `work` did not run. */
  repeated: boolean;
  /** That twin was itself asked for with `anyway`, so sending that again won't do it again either. */
  ofForced: boolean;
  /** The person changed something else after the twin, which may have undone it. */
  changedSince: boolean;
};

/**
 * Runs `work` unless its twin already did, in which case `repeated` is true and
 * the answer is the twin's.
 *
 * `anyway` is for a person who does mean it a second time, and passes over one
 * thing: an ordinary twin that is FINISHED. The app may send this request twice
 * as well, `anyway` and all, so one of those is still held back by another; and
 * by a twin that was not over when this was sent, whatever it was, since nobody
 * can have looked yet whether that one worked. A third on purpose has to wait out
 * the 90 seconds.
 *
 * For the same reason a request that was already waiting when its twin failed is
 * answered with that failure: a crash may have come after the change was made.
 *
 * If that second time fails, the first one still happened, so its answer counts
 * again: every attempt has a row of its own, and a failed one is passed over.
 * Without that, the retry after the failure would do the first one's work
 * again, and an error is exactly when a model tries again.
 */
export async function once(
  { userId, key }: { userId: string; key: string },
  work: () => Promise<ToolResult>,
  {
    anyway = false,
    clock = Date.now,
    patienceMs = PATIENCE_MS,
    sentAt = clock(),
  }: Options = {},
): Promise<Answered> {
  await sweep(clock());
  const begun = await begin(userId, key, { anyway, sentAt }, clock());
  if (begun.first)
    return {
      result: await answerOf(begun.first, clock, patienceMs),
      repeated: true,
      ofForced: begun.first.forced,
      changedSince: await changedAfter(userId, begun.first.id),
    };

  let result: ToolResult;
  try {
    result = await work();
  } catch (error) {
    await finish(begun.id, { doneAt: new Date(clock()), worked: false });
    throw error;
  }
  await finish(begun.id, {
    doneAt: new Date(clock()),
    worked: !result.isError,
    answer: JSON.stringify(result),
  });
  return { result, repeated: false, ofForced: false, changedSince: false };
}

/** The twin's row, or a new one of our own. The lock is what stops two from both finding nothing. */
async function begin(
  userId: string,
  key: string,
  { anyway, sentAt }: { anyway: boolean; sentAt: number },
  now: number,
): Promise<{ first: McpAnswer } | { first: null; id: number }> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(${REPEAT_LOCK_NS}::int4, hashtext(${key}))) AS _lock`;
    const first = await tx.mcpAnswer.findFirst({
      where: {
        key,
        OR: [
          {
            worked: true,
            doneAt: { gte: new Date(now - REPEAT_WINDOW_MS) },
            ...(anyway
              ? { OR: [{ forced: true }, { doneAt: { gt: new Date(sentAt) } }] }
              : {}),
          },
          { worked: false, doneAt: { gt: new Date(sentAt) } },
          {
            doneAt: null,
            startedAt: { gte: new Date(now - ABANDONED_MS) },
          },
        ],
      },
      orderBy: { id: "desc" },
    });
    if (first) return { first };
    const { id } = await tx.mcpAnswer.create({
      data: { key, userId, forced: anyway, startedAt: new Date(now) },
      select: { id: true },
    });
    return { first: null, id };
  });
}

/** What the twin was answered, once it has been. */
async function answerOf(
  first: McpAnswer,
  clock: () => number,
  patienceMs: number,
): Promise<ToolResult> {
  let row: McpAnswer | null = first;
  while (row && row.doneAt === null) {
    if (clock() - row.startedAt.getTime() > patienceMs)
      return refused(NOT_FINISHED);
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    row = await prisma.mcpAnswer.findUnique({ where: { id: first.id } });
  }
  // It crashed, so nobody knows how far it came. That is this one's answer too.
  if (!row?.answer)
    throw new Error("The same request, sent a moment before, failed.");
  return JSON.parse(row.answer) as ToolResult;
}

/**
 * Never throws: the work is done by now, and must not be reported as failed
 * because this could not be written. A twin then finds it unfinished, and is
 * told to look before it does anything again.
 */
async function finish(
  id: number,
  data: { doneAt: Date; worked: boolean; answer?: string },
): Promise<void> {
  try {
    await prisma.mcpAnswer.updateMany({ where: { id }, data });
  } catch (error) {
    console.error(`[mcp] answer not kept: ${safeError(error)}`);
  }
}

/** Takes out everybody's rows that are past their time. Nothing else ever would. */
async function sweep(now: number): Promise<void> {
  try {
    await prisma.mcpAnswer.deleteMany({
      where: {
        OR: [
          { doneAt: { lt: new Date(now - REPEAT_WINDOW_MS) } },
          { doneAt: null, startedAt: { lt: new Date(now - ABANDONED_MS) } },
        ],
      },
    });
  } catch (error) {
    // Two sweeps at once can get in each other's way. The next one does it.
    console.error(`[mcp] old answers not swept: ${safeError(error)}`);
  }
}
