import { randomBytes } from "node:crypto";

import { refused, type ToolResult } from "@/lib/mcp/define";
import { EXTENSION, sniffFileType } from "@/lib/mcp/file-type";
import {
  isUploadPurpose,
  megabytes,
  UPLOAD_PURPOSES,
  type UploadPurpose,
} from "@/lib/mcp/upload-purposes";
import { prisma } from "@/lib/prisma";
import type { McpUpload } from "@/generated/prisma/client";

/**
 * How a file gets from a person to a tool.
 *
 * Neither product hands a file to a connector like this one, so the tool answers
 * with a link, the person opens it signed in and drops the file there, and the
 * tool that wanted it takes it by its id. A link is one person's, good for half
 * an hour, and its file is used once.
 *
 * Holding the id opens nothing by itself: the page and the tools both ask that
 * the row is the signed-in person's own.
 */
export const UPLOAD_TTL_MINUTES = 30;

const until = (now: Date) =>
  new Date(now.getTime() + UPLOAD_TTL_MINUTES * 60 * 1000);

export const uploadPath = (id: string): string => `/connect/upload/${id}`;

/**
 * A link for one file. The same purpose and label while nothing has been
 * dropped yet is the same request, so it gets the same link, with its half hour
 * started again. Once a file is there, or was used, it is a new one: a link
 * that says "already used" is no answer to somebody asking for one.
 */
export async function createUpload(
  userId: string,
  { purpose, label }: { purpose: UploadPurpose; label: string },
  now: Date = new Date(),
): Promise<{ upload: Pick<McpUpload, "id" | "expiresAt">; isNew: boolean }> {
  // Everybody's that ran out. These rows can hold megabytes each, and nothing
  // else would ever remove them.
  await prisma.mcpUpload.deleteMany({ where: { expiresAt: { lte: now } } });
  const expiresAt = until(now);
  const waiting = await prisma.mcpUpload.findFirst({
    where: { userId, purpose, label, uploadedAt: null, usedAt: null },
    select: { id: true },
  });
  if (waiting) {
    const { count } = await prisma.mcpUpload.updateMany({
      where: { id: waiting.id, uploadedAt: null },
      data: { expiresAt },
    });
    if (count === 1)
      return { upload: { id: waiting.id, expiresAt }, isNew: false };
  }
  const id = randomBytes(32).toString("base64url");
  await prisma.mcpUpload.create({
    data: { id, userId, purpose, label, createdAt: now, expiresAt },
  });
  return { upload: { id, expiresAt }, isNew: true };
}

export type UploadState = "waiting" | "ready" | "used";
/** What the page and the status tool may say about an upload: everything but the file. */
export type UploadView = {
  id: string;
  purpose: UploadPurpose;
  label: string;
  state: UploadState;
  mimeType: string | null;
  size: number | null;
  expiresAt: Date;
};

/** This person's upload, or null when it is somebody else's, has run out, or never was. */
export async function uploadFor(
  userId: string,
  id: string,
  now: Date = new Date(),
): Promise<UploadView | null> {
  const row = await prisma.mcpUpload.findFirst({
    where: { id, userId, expiresAt: { gt: now } },
    omit: { bytes: true },
  });
  if (!row || !isUploadPurpose(row.purpose)) return null;
  return {
    id: row.id,
    purpose: row.purpose,
    label: row.label,
    state: row.usedAt ? "used" : row.uploadedAt ? "ready" : "waiting",
    mimeType: row.mimeType,
    size: row.size,
    expiresAt: row.expiresAt,
  };
}

export const UPLOAD_GONE =
  "This upload link has expired or isn't yours. Ask for a new one.";

/**
 * Keeps the file somebody dropped. A second drop replaces the first until a tool
 * has taken it, for the person who picked the wrong one.
 */
export async function keepUpload(
  userId: string,
  id: string,
  file: Blob,
  now: Date = new Date(),
): Promise<{ ok: true } | { ok: false; error: string }> {
  const upload = await uploadFor(userId, id, now);
  if (!upload) return { ok: false, error: UPLOAD_GONE };
  if (upload.state === "used")
    return {
      ok: false,
      error: "This file has already been used. Ask for a new link.",
    };

  const { maxBytes, types, kinds } = UPLOAD_PURPOSES[upload.purpose];
  if (file.size === 0) return { ok: false, error: "Choose a file first." };
  if (file.size > maxBytes) {
    return { ok: false, error: `That file is over ${megabytes(maxBytes)}.` };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  // Trust the bytes, not the upload's Content-Type: they are served back later.
  const mimeType = sniffFileType(bytes);
  if (!mimeType || !(types as readonly string[]).includes(mimeType))
    return { ok: false, error: `That file isn't ${kinds}.` };

  const { count } = await prisma.mcpUpload.updateMany({
    where: { id, userId, usedAt: null },
    // Half an hour again from here: the person has done their part, and the app
    // must not find the file gone because they took their time.
    data: {
      bytes,
      mimeType,
      size: bytes.length,
      uploadedAt: now,
      expiresAt: until(now),
    },
  });
  return count === 1 ? { ok: true } : { ok: false, error: UPLOAD_GONE };
}

/**
 * What the file is called from here on. The website keeps a receipt's or a PDF's
 * name and shows it, so it is the label the person read, in letters no folder or
 * header minds.
 */
function fileName(label: string, mimeType: string): string {
  const words = label
    .replace(/[^\p{L}\p{N} ._-]+/gu, " ")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+| +$/g, "")
    .slice(0, 80);
  return `${words || "upload"}.${EXTENSION[mimeType]}`;
}

/**
 * Runs `work` with the file, once.
 *
 * The upload is claimed before `work` starts, so two calls at the same moment
 * cannot both spend it. If `work` refuses or fails it is given back: the person
 * should not have to drop the same file again because the month they named was
 * already closed. When it works the bytes go, and only the row stays to say "used".
 */
export async function withUpload(
  userId: string,
  id: string,
  purpose: UploadPurpose,
  work: (file: File) => Promise<ToolResult>,
  now: Date = new Date(),
): Promise<ToolResult> {
  const upload = await uploadFor(userId, id, now);
  if (!upload)
    return refused(
      "There's no such upload, or its link has expired. Make a new one with create_upload_link.",
      "upload_id",
    );
  if (upload.purpose !== purpose) {
    return refused(
      `That file was uploaded as a ${upload.purpose}, and this needs a ${purpose}. Make a new link with create_upload_link.`,
      "upload_id",
    );
  }
  if (upload.state === "waiting")
    return refused(
      "The file hasn't been dropped yet. Ask the person to open the link, then try again.",
      "upload_id",
    );

  const { count } = await prisma.mcpUpload.updateMany({
    where: { id, userId, usedAt: null, uploadedAt: { not: null } },
    data: { usedAt: now },
  });
  const row =
    count === 1 ? await prisma.mcpUpload.findUnique({ where: { id } }) : null;
  if (!row?.bytes || !row.mimeType)
    return refused(
      "That file has already been used. Make a new link with create_upload_link.",
      "upload_id",
    );

  const giveBack = () =>
    prisma.mcpUpload.updateMany({ where: { id }, data: { usedAt: null } });
  let result: ToolResult;
  try {
    result = await work(
      new File([row.bytes], fileName(row.label, row.mimeType), {
        type: row.mimeType,
      }),
    );
  } catch (error) {
    await giveBack();
    throw error;
  }
  if (result.isError) await giveBack();
  else
    await prisma.mcpUpload.updateMany({ where: { id }, data: { bytes: null } });
  return result;
}
