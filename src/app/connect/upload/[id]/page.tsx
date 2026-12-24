import type { Metadata } from "next";

export const metadata: Metadata = { title: "Upload a file" };
import { notFound, redirect } from "next/navigation";
import { mcpEnabled } from "@/lib/mcp/config";
import { gateFor, personAtBrowser } from "@/lib/mcp/oauth/person";
import { UPLOAD_GONE, uploadFor, uploadPath } from "@/lib/mcp/uploads";
import { signInAgainFor } from "@/lib/safe-next";
import { UploadDrop } from "../../_components/UploadDrop";

/** Where a person drops the file their Claude or ChatGPT asked for (src/lib/mcp/uploads.ts). */
export default async function UploadPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  if (!mcpEnabled()) notFound();
  const here = uploadPath((await params).id);
  const user = await personAtBrowser();
  if (!user) redirect(signInAgainFor(here));
  const gate = await gateFor(user, here);
  if (gate) redirect(gate);
  const upload = await uploadFor(user.id, (await params).id);

  return (
    <main className="flex flex-1 justify-center bg-canvas px-6 py-10">
      <div className="w-full max-w-lg self-start rounded-2xl border border-line bg-surface p-8 shadow-sm">
        <h1 className="break-words text-2xl font-bold text-ink">
          {upload ? upload.label : "Upload a file"}
        </h1>
        {!upload ? (
          <p className="mt-2 text-sm text-muted-fg">{UPLOAD_GONE}</p>
        ) : upload.state === "used" ? (
          <p className="mt-2 text-sm text-muted-fg">
            This file has been used. Ask your AI app for a new link to send
            another.
          </p>
        ) : (
          <>
            <p className="mt-2 text-sm text-muted-fg">
              Your AI app asked for this file. It can be used once, and only for
              you.
            </p>
            <UploadDrop
              uploadId={upload.id}
              purpose={upload.purpose}
              ready={upload.state === "ready"}
            />
          </>
        )}
      </div>
    </main>
  );
}
