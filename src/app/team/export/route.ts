// The team directory as a spreadsheet, for a link: the same file the page's
// Download Excel button makes, over the people `q` finds. A route isn't covered
// by the page's gate, so it checks for itself.

import type { NextRequest } from "next/server";
import { auth } from "@/auth";
import { isApprovedUser } from "@/lib/approval";
import {
  searchTeam,
  teamWorkbook,
  teamWorkbookName,
} from "@/lib/teamDirectory";
import { teamRoster } from "@/lib/teamRoster";

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id)
    return new Response("Sign in required", { status: 401 });
  if (!(await isApprovedUser(session.user)))
    return new Response("Not authorized", { status: 403 });

  const rows = searchTeam(
    await teamRoster(session.user.id),
    new URL(req.url).searchParams.get("q") ?? "",
  );
  const file = teamWorkbook(rows);
  return new Response(file, {
    headers: {
      "Content-Type": file.type,
      "Content-Disposition": `attachment; filename="${teamWorkbookName()}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
