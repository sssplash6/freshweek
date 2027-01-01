// The team directory as a spreadsheet, for a link: the same file the page's
// Download Excel button makes, over the people `q` finds. A route isn't covered
// by the page's gate, so it checks for itself. Only the Claude and ChatGPT
// connector gives out this link, so it is there only while that is on.

import type { NextRequest } from "next/server";
import { auth } from "@/auth";
import { isApprovedUser } from "@/lib/approval";
import { mcpEnabled } from "@/lib/mcp/config";
import {
  searchTeam,
  teamWorkbook,
  teamWorkbookName,
} from "@/lib/teamDirectory";
import { teamRoster } from "@/lib/teamRoster";

export async function GET(req: NextRequest) {
  if (!mcpEnabled()) return new Response("Not found", { status: 404 });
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
