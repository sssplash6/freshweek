// Stands in for "@/auth" in a test, since Vitest cannot start Auth.js:
//
//   vi.mock("@/auth", () => import("@/test/auth"));
//
// Nobody is signed in until `signInAs` (test/payroll.ts) says so. Unlike a bare
// `vi.fn()`, this `auth()` answers with the acting person the way the real one
// does, through the same wrapper (lib/acting-session.ts). So a connector tool
// that passes here passed because of who the connector said was asking.

import { vi } from "vitest";
import type { Session } from "next-auth";
import { answeringAsActing } from "@/lib/acting-session";

/** What the website's own session says. */
export const session = vi.fn(async (): Promise<Session | null> => null);

export const auth = Object.assign(answeringAsActing(session), {
  // For `signInAs`, which was written for a bare mock.
  mockResolvedValue: (value: Session | null) =>
    session.mockResolvedValue(value),
});

export const signIn = vi.fn();
export const signOut = vi.fn();
