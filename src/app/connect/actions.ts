"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/auth";
import type { ActionResult } from "@/lib/actionResult";
import { mcpEnabled } from "@/lib/mcp/config";
import { endGrant } from "@/lib/mcp/oauth/grants";
import { keepUpload, uploadPath } from "@/lib/mcp/uploads";

/** Disconnect one of your own AI apps, now: its next request is refused. */
export async function disconnectApp(grantId: string): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: "Sign in to do that." };
  // Nothing to say when it was not there: the list redraws without it either way.
  await endGrant(session.user.id, String(grantId));
  revalidatePath("/connect");
  return { ok: true };
}

/** The file dropped at /connect/upload/[id], kept for the tool that asked for it. */
export async function dropUpload(formData: FormData): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: "Sign in to do that." };
  if (!mcpEnabled()) {
    return { ok: false, error: "Uploads for AI apps are turned off." };
  }
  const id = String(formData.get("uploadId") ?? "");
  const file = formData.get("file");
  if (!(file instanceof File)) {
    return { ok: false, error: "Choose a file first." };
  }
  const kept = await keepUpload(session.user.id, id, file);
  if (kept.ok) revalidatePath(uploadPath(id));
  return kept;
}
