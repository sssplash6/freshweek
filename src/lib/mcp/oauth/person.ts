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
 *
 * And only one made for the address the account has NOW. A session names the
 * account and lasts a month, so after an account was moved to another address the
 * browser that had it before is still signed in as it. That runs out; an app
 * connected from there would renew itself for ever. So it signs in again first.
 */
export async function personAtBrowser(): Promise<User | null> {
  const session = await auth();
  if (!session?.user?.id) return null;
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
  });
  const sameAddress =
    user?.email?.toLowerCase() === session.user.email?.toLowerCase();
  return sameAddress ? user : null;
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
