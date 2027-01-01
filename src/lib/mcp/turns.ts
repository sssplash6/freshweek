// Server-only.

import { AsyncLocalStorage } from "node:async_hooks";

import { refused, type ToolResult } from "@/lib/mcp/define";
import { safeError } from "@/lib/mcp/log";
import { prisma } from "@/lib/prisma";

/**
 * Changes that wait for one another.
 *
 * A browser tab sends its saves in turn. An AI app sends as many as it likes at
 * once, and most tools read a record, put the given fields on top and save all
 * of it: two of those at once would each undo the other and both say it worked.
 *
 * So one person's changes are made one after another (`inTurn`, which run.ts
 * puts around every one). Where two PEOPLE changing the same thing at once would
 * spoil it, the tool waits for that thing as well (`alone`).
 *
 * In the database, because this app may run as several instances. A turn is a
 * row of McpAnswer with no answer in it: there while it lasts, and for 90 seconds
 * after it when it changed something, so that a repeated call can tell that
 * other changes came after the first one (repeat.ts).
 */

/** How long a change waits for the ones sent before it. */
const WAIT_MS = 30 * 1000;
/**
 * How long one change may keep the next waiting. Past it, it is taken for stuck
 * or for one whose instance was stopped.
 */
const TURN_MS = 2 * 60 * 1000;
const LOOK_EVERY_MS = 100;

/** Namespace for the advisory lock that lets one at a time look and begin. */
const TURN_LOCK_NS = 5_207_886;

const turnKey = (userId: string) => `turn:${userId}`;

type Options = { waitMs?: number; turnMs?: number };

/** The ones of this instance, in the order they came. The database only says whether somebody has it. */
const store = globalThis as unknown as {
  mcpTurns?: Map<string, Promise<void>>;
};
const queues: Map<string, Promise<void>> = (store.mcpTurns ??= new Map());

/**
 * One person's changes, one after another. Other people's do not wait, and
 * neither does looking something up.
 *
 * `late` is the answer when the earlier ones take too long: `work` is then never
 * run. `changed` says whether it changed anything.
 */
export async function inTurn<T>(
  userId: string,
  work: () => Promise<T>,
  {
    late,
    changed,
    ...times
  }: { late: () => T; changed: (result: T) => boolean } & Options,
): Promise<T> {
  return held(turnKey(userId), userId, work, { late, keep: changed, ...times });
}

export const ENDED =
  "This app was disconnected from FreshWeek before the change was made, so nothing was changed. To go on, the person connects it again.";

/**
 * Whether the connection a change came through still stands. run.ts asks it when
 * the change's turn comes and leaves it here, for a tool that then waits once more
 * (`alone`) to ask again: that wait is as long as the first one.
 */
export const stillThere = new AsyncLocalStorage<() => Promise<boolean>>();

export const SOMEBODY_ELSE =
  "Somebody else is changing the same thing at this moment, so nothing was done. Look it up again, then decide.";

/**
 * Nobody else's tool call changes `what` while `work` runs. For what two people
 * may well do at once, and only the second of two would notice: settling one
 * person's fines, paying one request. Between tools only.
 */
export async function alone(
  userId: string,
  what: string,
  work: () => Promise<ToolResult>,
  times: Options = {},
): Promise<ToolResult> {
  const asked = async () => {
    const there = stillThere.getStore();
    return there && !(await there()) ? refused(ENDED) : work();
  };
  return held(`alone:${what}`, userId, asked, {
    late: () => refused(SOMEBODY_ELSE),
    keep: () => false,
    ...times,
  });
}

/** The same for several things, always taken in one order, so that two of these never wait for each other. */
export async function aloneAll(
  userId: string,
  whats: readonly string[],
  work: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const [first, ...rest] = [...new Set(whats)].sort();
  if (first === undefined) return work();
  return alone(userId, first, () => aloneAll(userId, rest, work));
}

async function held<T>(
  key: string,
  userId: string,
  work: () => Promise<T>,
  {
    late,
    keep,
    waitMs = WAIT_MS,
    turnMs = TURN_MS,
  }: { late: () => T; keep: (result: T) => boolean } & Options,
): Promise<T> {
  const until = Date.now() + waitMs;
  const before = queues.get(key);
  let end = () => {};
  const mine = new Promise<void>((resolve) => (end = resolve));
  const last = (before ?? Promise.resolve())
    .then(() => within(mine, turnMs))
    .then(() => {});
  queues.set(key, last);
  void last.then(() => {
    if (queues.get(key) === last) queues.delete(key);
  });
  try {
    if (before && !(await within(before, waitMs))) return late();
    const row = await begin(key, userId, until, turnMs);
    if (row === null) return late();
    let kept = true;
    try {
      const result = await work();
      kept = keep(result);
      return result;
    } finally {
      await over(row, kept);
    }
  } finally {
    end();
  }
}

/** Whether it ended in time. */
function within(ending: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void ending.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** A row of our own once no other instance has one, or null when that took too long. */
async function begin(
  key: string,
  userId: string,
  until: number,
  turnMs: number,
): Promise<number | null> {
  for (;;) {
    const id = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(${TURN_LOCK_NS}::int4, hashtext(${key}))) AS _lock`;
      const now = Date.now();
      const other = await tx.mcpAnswer.findFirst({
        where: {
          key,
          doneAt: null,
          startedAt: { gte: new Date(now - turnMs) },
        },
        select: { id: true },
      });
      if (other) return null;
      const { id } = await tx.mcpAnswer.create({
        data: { key, userId, startedAt: new Date(now) },
        select: { id: true },
      });
      return id;
    });
    if (id !== null) return id;
    if (Date.now() + LOOK_EVERY_MS > until) return null;
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
  }
}

/** Never throws: the work is done by now, and must not be reported as failed for this. */
async function over(id: number, kept: boolean): Promise<void> {
  try {
    if (kept)
      await prisma.mcpAnswer.updateMany({
        where: { id },
        data: { doneAt: new Date(), worked: true },
      });
    else await prisma.mcpAnswer.deleteMany({ where: { id } });
  } catch (error) {
    console.error(`[mcp] turn not ended: ${safeError(error)}`);
  }
}

/** Whether this person changed anything after the row `id` was written. */
export async function changedAfter(
  userId: string,
  id: number,
): Promise<boolean> {
  const later = await prisma.mcpAnswer.findFirst({
    where: { key: turnKey(userId), worked: true, id: { gt: id } },
    select: { id: true },
  });
  return later !== null;
}
