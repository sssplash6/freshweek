// Serves a meeting's uploaded notes PDF, inline, for the reader embedded on
// the meeting page (and its Open link). Same access as the page: whoever
// uploaded it and the people on its attendee list.

import { auth } from "@/auth";
import { isApprovedUser } from "@/lib/approval";
import { prisma } from "@/lib/prisma";
import { meetingAccess } from "@/lib/meetingNotesJobs";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  const user = session?.user;
  if (!user?.id) return new Response("Sign in required", { status: 401 });
  if (!(await isApprovedUser(user))) return new Response("Not allowed", { status: 403 });

  const { id } = await params;
  if (!(await meetingAccess(user.id, id))) return new Response("Not found", { status: 404 });
  const file = await prisma.meetingNoteFile.findUnique({
    where: { meetingNoteId: id },
    select: { filename: true, bytes: true },
  });
  if (!file) return new Response("Not found", { status: 404 });

  // ASCII fallback plus RFC 5987 for names outside ASCII.
  const ascii = file.filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return new Response(Buffer.from(file.bytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
