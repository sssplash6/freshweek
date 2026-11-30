// The signed-in mentor's live hours pay, as JSON — what the dashboard widget
// (app/dashboard/_components/HoursWidget.tsx) polls to stay current while the
// page is open. Only ever the caller's own figures; see lib/hoursLive.ts.

import { auth } from "@/auth";
import { isApprovedUser } from "@/lib/approval";
import { liveHoursForUserId } from "@/lib/hoursLive";

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return new Response("Sign in required", { status: 401 });
  if (!(await isApprovedUser(session.user))) {
    return new Response("Not approved yet", { status: 403 });
  }
  return Response.json(await liveHoursForUserId(session.user.id), {
    headers: { "cache-control": "no-store" },
  });
}
