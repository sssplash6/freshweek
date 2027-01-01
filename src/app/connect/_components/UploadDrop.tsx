"use client";

import { useState } from "react";
import {
  megabytes,
  UPLOAD_PURPOSES,
  type UploadPurpose,
} from "@/lib/mcp/upload-purposes";
import { dropUpload } from "../actions";

type Said = { ok: boolean; words: string } | null;

/**
 * One file, dropped or picked, sent the moment it is chosen. Its size is looked
 * at here first, so somebody with a slow connection isn't told after the wait.
 */
export function UploadDrop({
  uploadId,
  purpose,
  ready,
}: {
  uploadId: string;
  purpose: UploadPurpose;
  /** Whether a file is there already; choosing another replaces it. */
  ready: boolean;
}) {
  const { name, types, kinds, maxBytes } = UPLOAD_PURPOSES[purpose];
  const [said, setSaid] = useState<Said>(null);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const here = ready || said?.ok === true;

  async function send(file: File | undefined) {
    if (!file || busy) return;
    if (file.size > maxBytes) {
      setSaid({
        ok: false,
        words: `That file is over ${megabytes(maxBytes)}.`,
      });
      return;
    }
    setBusy(true);
    setSaid(null);
    try {
      const body = new FormData();
      body.set("uploadId", uploadId);
      body.set("file", file);
      const res = await dropUpload(body);
      setSaid(
        res.ok
          ? {
              ok: true,
              words:
                "Uploaded. Go back to your AI app and tell it the file is there.",
            }
          : { ok: false, words: res.error },
      );
    } catch {
      setSaid({ ok: false, words: "That didn't upload. Try again." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        void send(e.dataTransfer.files[0]);
      }}
      className={`mt-4 flex min-h-44 flex-col items-center justify-center gap-3 rounded-xl border border-dashed px-4 py-6 text-center transition ${
        over ? "border-brand bg-brand-soft" : "border-line bg-canvas"
      }`}
    >
      <p className="text-sm text-muted-fg">
        {name}. Drop it here, or choose it from this device: {kinds}, up to{" "}
        {megabytes(maxBytes)}.
      </p>
      <label
        className={`cursor-pointer rounded-full bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-brand ${
          busy ? "pointer-events-none opacity-60" : ""
        }`}
      >
        {busy ? "Uploading…" : here ? "Replace file" : "Choose file"}
        <input
          type="file"
          accept={types.join(",")}
          disabled={busy}
          className="sr-only"
          onChange={(e) => {
            void send(e.target.files?.[0]);
            // So picking the same file again after an error is a change.
            e.target.value = "";
          }}
        />
      </label>
      <p
        role="status"
        className={`text-sm ${said && !said.ok ? "text-red-600" : "text-ink"}`}
      >
        {said
          ? said.words
          : ready
            ? "The file is here. Go back to your AI app and tell it so."
            : null}
      </p>
    </div>
  );
}
