/**
 * An error for the server's log, without what people wrote.
 *
 * Some errors quote what they were given: Prisma's validation error prints the
 * whole call, note and all, and a JSON error prints the text it could not read.
 * Those keep their name, code and stack and lose their words. Everything else
 * keeps the first line of its message, which is the program's own.
 */
const QUOTES_ITS_INPUT = /^(PrismaClient|SyntaxError|ZodError|\$ZodError)/;
const FRAMES = 12;

/**
 * Words that somebody else may have had a hand in, as one line of the log and
 * not a long one. A line break in them would let a caller write lines of their
 * own under ours, and the start of a line is what says who wrote it.
 */
export const loggable = (words: string): string =>
  words
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .trim()
    .slice(0, 300);

export function safeError(error: unknown): string {
  if (!(error instanceof Error)) return `threw ${typeof error}`;
  const { name, message, stack = "" } = error;
  const code =
    "code" in error && typeof error.code === "string"
      ? ` ${loggable(error.code).slice(0, 40)}`
      : "";
  const words =
    QUOTES_ITS_INPUT.test(name) || QUOTES_ITS_INPUT.test(error.constructor.name)
      ? ""
      : `: ${loggable(message.split("\n")[0])}`;
  // The message is part of the stack, and one of several lines can look like a
  // frame, so it is cut out by its length and not by its shape.
  const at = message ? stack.indexOf(message) : -1;
  const frames = (at < 0 ? stack : stack.slice(at + message.length))
    .split("\n")
    .filter((line) => /^\s+at /.test(line))
    .slice(0, FRAMES);
  return [`${name}${code}${words}`, ...frames].join("\n");
}
