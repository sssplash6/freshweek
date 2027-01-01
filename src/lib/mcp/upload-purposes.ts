import { MAX_PDF_BYTES } from "@/lib/meetingNotes";
import { MAX_RECEIPT_BYTES, RECEIPT_MIME_TYPES } from "@/lib/payrollTypes";

/**
 * What a file dropped at /connect/upload can be for. One entry per action that
 * takes a file, with that action's own limits, so a file the page accepts is one
 * the action will accept.
 *
 * There is none for a document that shows bank or card details, and there never
 * should be: those do not go through an AI app, in either direction.
 *
 * Nothing server-only here: the page reads it in the browser.
 */
export const UPLOAD_PURPOSES = {
  meeting_pdf: {
    name: "Meeting notes, as a PDF",
    types: ["application/pdf"],
    kinds: "a PDF",
    maxBytes: MAX_PDF_BYTES,
  },
  expense_receipt: {
    name: "Receipt for an expense",
    types: RECEIPT_MIME_TYPES,
    kinds: "a photo (JPEG, PNG, WebP or HEIC) or a PDF",
    maxBytes: MAX_RECEIPT_BYTES,
  },
} as const satisfies Record<
  string,
  { name: string; types: readonly string[]; kinds: string; maxBytes: number }
>;

export type UploadPurpose = keyof typeof UPLOAD_PURPOSES;

export const UPLOAD_PURPOSE_NAMES = Object.keys(UPLOAD_PURPOSES) as [
  UploadPurpose,
  ...UploadPurpose[],
];

export function isUploadPurpose(value: string): value is UploadPurpose {
  return Object.hasOwn(UPLOAD_PURPOSES, value);
}

/** "8 MB": every limit here is a whole number of them. */
export const megabytes = (bytes: number): string =>
  `${bytes / (1024 * 1024)} MB`;
