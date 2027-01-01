import { mcpOrigin, TELEGRAM_PATH } from "@/lib/mcp/config";

/**
 * The staff's Telegram bot, the one app that is set up by hand and not found in
 * the list (apps.ts), because half of it is ours: the page people come back to
 * is on this site, and passes the code on to Telegram.
 *
 * `MCP_TELEGRAM_BOT` is the bot's username, and turns it on. The name is read
 * from there only: a name in an address could be anybody's bot.
 */

export const STAFF_BOT_ID = "freshman-staff-bot";

/** The host a connection of the bot's is kept and shown under. */
export const STAFF_BOT_HOST = "t.me";
export const STAFF_BOT_NAME = "Staff bot in Telegram";

/** Says which of the two sites a code is from. The bot reads it. */
const LETTER = "w";

/** Telegram's own rule for a bot's username: 5 to 32 letters, digits and underscores, a letter first, "bot" last. */
const USERNAME = /^(?=.{5,32}$)[A-Za-z][A-Za-z0-9_]*bot$/i;

let complained: string | null = null;

/** The bot's username, without the @; null when there is none, and the bot is then unknown here. */
export function telegramBot(): string | null {
  const name = (process.env.MCP_TELEGRAM_BOT ?? "").trim();
  if (name === "") return null;
  if (USERNAME.test(name)) return name;
  // Said once, or a mistyped name would look the same as none.
  if (complained !== name)
    console.warn(
      "[mcp] MCP_TELEGRAM_BOT is not a bot's username, so the staff bot is off. Write it without the @.",
    );
  complained = name;
  return null;
}

/** The only address the bot may have a person sent back to. */
export const staffBotRedirect = (): string => `${mcpOrigin()}${TELEGRAM_PATH}`;

/** What Telegram carries after "start=": 64 characters at most, of which the letter takes two. */
const CODE = /^[A-Za-z0-9_-]{16,62}$/;

/** The address that hands `code` to the bot, or null when it is no code of ours. */
export const openBotWith = (bot: string, code: string): string | null =>
  CODE.test(code) ? `https://t.me/${bot}?start=${LETTER}_${code}` : null;
