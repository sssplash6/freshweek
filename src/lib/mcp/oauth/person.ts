// Server-only: the person at the browser, for the pages of the connector.

import { auth } from "@/auth";
import { isApprovedUser } from "@/lib/approval";
import { mayConnect } from "@/lib/mcp/oauth/grants";
import { prisma } from "@/lib/prisma";
import { gateTo } from "@/lib/safe-next";
import type { User } from "@/generated/prisma/client";

/**
 * Who the WEBSITE has signed in, read from the database: a session outlives the
 * account it was made for. Only the session cookie counts. A connector's token
 * is not a person at a browser, and opens nothing here.
 */
export async function personAtBrowser(): Promise<User | null> {
  const session = await auth();
  return session?.user?.id
    ? prisma.user.findUnique({ where: { id: session.user.id } })
    : null;
}

/**
 * The page this person has to get past first, or null when none is in the way.
 * The two that hold somebody back everywhere else hold them back here as well,
 * and bring them to `here` once they are through.
 */
export async function gateFor(
  user: User,
  here: string,
): Promise<string | null> {
  if (await mayConnect(user)) return null;
  return gateTo(
    (await isApprovedUser(user)) ? "/onboarding" : "/pending",
    here,
  );
}
