// Server-only: how `auth()` comes to answer with the acting person
// (lib/acting-as.ts). Apart from src/auth.ts so a test can use it without
// starting Auth.js, which Vitest cannot load.

import type { Session } from "next-auth";
import { actingUserId } from "@/lib/acting-as";
import { prisma } from "@/lib/prisma";

/** As long as a session signed in just now would last (Auth.js's default). */
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The session of the person the server is acting as, in the shape a signed-in
 * one has. Their name and email are read now, not remembered from a sign-in:
 * who is an admin or in finance is decided by the email, everywhere.
 *
 * Null when the account is gone, which every caller already takes to mean
 * nobody is signed in.
 */
async function sessionOf(userId: string): Promise<Session | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, name: true, email: true, image: true },
  });
  if (!user) return null;
  return { user, expires: new Date(Date.now() + SESSION_MS).toISOString() };
}

/**
 * `auth` with one change: asked with no arguments, as pages, actions and route
 * handlers ask it, it answers with the acting person when there is one. Every
 * other use (wrapping a handler, the proxy, an API route's request) is passed
 * on as it came, and so is a plain call when nobody is acting.
 */
export function answeringAsActing<Auth extends (...args: never[]) => unknown>(
  auth: Auth,
): Auth {
  const passOn = auth as unknown as (...args: unknown[]) => unknown;
  const answer = (...args: unknown[]) => {
    const userId = args.length === 0 ? actingUserId() : undefined;
    return userId === undefined ? passOn(...args) : sessionOf(userId);
  };
  return answer as unknown as Auth;
}
