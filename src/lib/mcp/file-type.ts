import { isPdf } from "@/lib/meetingNotes";

/** The ending a file of each kind gets when it is handed to an action. */
export const EXTENSION: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
};

/** The brands an iPhone photo names itself by, in the box every HEIC file opens with. */
const HEIC_BRANDS = [
  "heic",
  "heix",
  "heim",
  "heis",
  "hevc",
  "hevx",
  "mif1",
  "msf1",
];

/**
 * What a file is, by its first bytes, or null when it is none of the kinds the
 * site takes. Never by its name or by what the browser called it: the file is
 * served back later, and a page dressed as a picture would run as ours.
 */
export function sniffFileType(bytes: Uint8Array): string | null {
  const starts = (at: number, ...expected: number[]) =>
    expected.every((byte, i) => bytes[at + i] === byte);
  const word = (at: number) => String.fromCharCode(...bytes.slice(at, at + 4));
  if (isPdf(bytes)) return "application/pdf";
  if (starts(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))
    return "image/png";
  if (word(0) === "RIFF" && word(8) === "WEBP") return "image/webp";
  if (word(4) === "ftyp" && HEIC_BRANDS.includes(word(8))) return "image/heic";
  return null;
}
