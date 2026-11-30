// Freshlog's server asks here for one mentor's live hours pay, to show the
// same card on its mentor home that FreshWeek shows on the dashboard
// (src/shared/hours-live). Server to server: nobody signs in, and the payroll
// secret both apps share (FRESHLOG_API_SECRET here, PAYROLL_API_SECRET there)
// is the whole gate, checked before anything is read.
//
//   GET /api/hours/v1/live?email=<the mentor's Freshlog email>
//
// Answers a LiveHours (src/shared/hours-live/view.ts) for the FreshWeek
// account that takes its hours from that email — the same figures, worked out
// by the same code (lib/hoursLive.ts), as that person's own dashboard card.

import { createHash, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { isApprovedUser } from "@/lib/approval";
import { freshlogClashReason } from "@/lib/hoursBilling";
import { liveHoursForUserId } from "@/lib/hoursLive";
import type { LiveHours } from "@/shared/hours-live/view";

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/**
 * Null when the call carries the secret; otherwise the refusal. Unset → 503
 * for everyone, so a deployment never given a secret answers nobody. Compared
 * as two SHA-256 digests in constant time (equal lengths, so timingSafeEqual
 * cannot throw, and the time taken says nothing about how much was right).
 */
function refusal(request: Request): Response | null {
  const secret = process.env.FRESHLOG_API_SECRET;
  if (!secret) return json({ error: "FRESHLOG_API_SECRET is not configured." }, 503);
  const match = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "");
  const given = createHash("sha256").update(match ? match[1] : "").digest();
  const expected = createHash("sha256").update(secret).digest();
  if (!match || !timingSafeEqual(given, expected)) return json({ error: "Unauthorized." }, 401);
  return null;
}

export async function GET(request: Request) {
  const refused = refusal(request);
  if (refused) return refused;

  const email = (new URL(request.url).searchParams.get("email") ?? "").trim().toLowerCase();
  if (!email.includes("@")) return json({ error: "Pass the mentor's email." }, 400);

  // Who files payroll on this Freshlog email: an account in a department,
  // linked to it by hand or signed up with it (lib/hoursBilling.ts
  // freshlogEmailOf). Freshlog only asks about mentors it has a rate for.
  const accounts = await prisma.user.findMany({
    where: {
      memberships: { some: {} },
      OR: [
        { freshlogEmail: email },
        { freshlogEmail: null, email: { equals: email, mode: "insensitive" } },
      ],
    },
    select: { id: true, email: true },
    take: 2,
  });

  let live: LiveHours;
  if (accounts.length === 0) {
    live = {
      state: "blocked",
      message: `Your hours are paid through FreshWeek, and no FreshWeek account takes its pay from ${email} yet. Sign up at freshweek.org with this email, or ask finance to link your account.`,
    };
  } else if (accounts.length > 1) {
    live = { state: "blocked", message: freshlogClashReason(email) };
  } else if (!(await isApprovedUser(accounts[0]))) {
    live = {
      state: "blocked",
      message: "Your FreshWeek account is still waiting for a department lead to approve it.",
    };
  } else {
    live = await liveHoursForUserId(accounts[0].id);
  }
  return json(live);
}
