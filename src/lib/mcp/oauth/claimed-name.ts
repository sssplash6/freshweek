/**
 * Not shown, or drawn as nothing: controls, marks that turn the text around them
 * the other way, and letters that are blank (U+2800 is a braille cell without a
 * dot). And every double quotation mark, so that a name inside a pair of ours
 * cannot close it and go on as if the page were speaking.
 */
const LEFT_OUT =
  /[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800"\u00ab\u00bb\u201c-\u201f\u2033\u2036\u2e42\u301d-\u301f\uff02\u275d\u275e\u{1f676}-\u{1f678}]+/gu;

/** Room for a name, and too little for a sentence. */
const MOST = 40;

/**
 * What an app calls itself, made fit to show: one line, short, and with nothing
 * in it that is invisible or passes for the page's own words. It is still only
 * the app's word. Null when nothing is left.
 */
export function claimedName(given: unknown): string | null {
  if (typeof given !== "string") return null;
  return (
    given.replace(LEFT_OUT, " ").trim().slice(0, MOST).toWellFormed().trim() ||
    null
  );
}
