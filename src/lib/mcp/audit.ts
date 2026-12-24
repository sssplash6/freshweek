import { prisma } from "@/lib/prisma";
import type { ToolKind } from "@/lib/mcp/define";
import { safeError } from "@/lib/mcp/log";

/**
 * One row for every tool an AI app ran, so "who did this, and through what" has
 * an answer after the fact. The change itself is recorded where the website
 * records it; this says it came from an app.
 *
 * Ids and nothing else out of the arguments. A note, an email, an amount or a
 * bank detail belongs in the record it was written to, not copied to a table
 * nobody guards.
 */

export type Outcome = "OK" | "REFUSED" | "REPEATED" | "LIMITED" | "ERROR";

export type AuditEntry = {
  userId: string;
  grantId: string;
  clientHost: string;
  tool: string;
  kind: ToolKind;
  outcome: Outcome;
  durationMs: number;
  /** The arguments as the tool's own schema read them; undefined when it did not get that far. */
  args: unknown;
};

const IS_ID_NAME = /^id$|^ids$|_ids?$|[a-z]Ids?$/;
/**
 * The two shapes this app gives out: a cuid, and 43 characters of base64url for
 * an upload. Nothing else is kept, whatever the argument is called: a card, a
 * phone or a passport number is letters and digits too.
 */
const IS_ID = /^c[a-z0-9]{24}$|^(?=.*[A-Za-z])[A-Za-z0-9_-]{43}$/;
const MAX_IDS = 50;

/**
 * The ids among a tool's arguments, by argument name, as JSON; null when there
 * are none. Give it only what the tool's schema has read: an argument the tool
 * does not have is a model's own invention, and its name says nothing.
 */
export function idsAmong(args: unknown): string | null {
  if (typeof args !== "object" || args === null || Array.isArray(args))
    return null;
  const found: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(args)) {
    if (name.length > 64 || !IS_ID_NAME.test(name)) continue;
    if (typeof value === "string" && IS_ID.test(value)) found[name] = value;
    if (Array.isArray(value)) {
      const ids = value
        .filter((v): v is string => typeof v === "string" && IS_ID.test(v))
        .slice(0, MAX_IDS);
      if (ids.length > 0) found[name] = ids;
    }
  }
  return Object.keys(found).length > 0 ? JSON.stringify(found) : null;
}

const DAY = 24 * 60 * 60 * 1000;
/**
 * How long a row is kept. What was changed is asked about long afterwards; what
 * was looked up is nearly every row there is, in the one database the site has.
 */
export const KEEP_DAYS = { read: 90, change: 365 } as const;

// On globalThis, as in limits.ts: one sweep for the process, not one per route.
// With several instances each sweeps for itself, which only finds less to do.
const store = globalThis as unknown as { mcpSweptAt?: number };

/** Removes the rows that are past their time. */
export async function sweepCalls(now: number = Date.now()): Promise<void> {
  await prisma.mcpCall.deleteMany({
    where: {
      OR: [
        {
          kind: "read",
          createdAt: { lt: new Date(now - KEEP_DAYS.read * DAY) },
        },
        { createdAt: { lt: new Date(now - KEEP_DAYS.change * DAY) } },
      ],
    },
  });
}

/** Never throws: the work is done by now, and a database that is slow must not turn it into a failure the app retries. */
export async function recordCall({
  args,
  ...entry
}: AuditEntry): Promise<void> {
  try {
    await prisma.mcpCall.create({ data: { ...entry, ids: idsAmong(args) } });
    // Once a day and after each start, from here, because nothing else touches the table.
    if (Date.now() - (store.mcpSweptAt ?? 0) > DAY) {
      store.mcpSweptAt = Date.now();
      await sweepCalls();
    }
  } catch (error) {
    console.error(`[mcp] call not recorded: ${safeError(error)}`);
  }
}
