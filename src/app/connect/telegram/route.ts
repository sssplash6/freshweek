import { mcpEnabled, mcpOrigin } from "@/lib/mcp/config";
import { notHere } from "@/lib/mcp/oauth/metadata";
import { backToBotPage, openTelegramPage } from "@/lib/mcp/oauth/page";
import { openBotWith, telegramBot } from "@/lib/mcp/oauth/telegram";

// The settings are read on every request, not once at build time.
export const dynamic = "force-dynamic";

/**
 * Where somebody who agreed to the staff's Telegram bot lands, with the code the
 * bot is waiting for. A bot has no address of its own to be sent to, so this page
 * hands the code on when the person presses the button.
 *
 * Nobody has to be signed in to see it, and nothing here says who they are. The
 * code is of use only to whoever made the link it came from: it is traded with a
 * secret made together with that link. That is the bot, for the one person who
 * asked it in Telegram. But anybody can make such a link and send it to somebody,
 * and then the code would do for them, which is why both pages warn against
 * agreeing to a link one was sent and against passing the code on.
 *
 * It is never logged or kept, and nothing that came with the request is shown
 * but the code, inside the button's address, once it has the shape of one.
 */
export function GET(request: Request) {
  const bot = telegramBot();
  if (!mcpEnabled() || !bot) return notHere();
  const { searchParams } = new URL(request.url);
  const single = (name: string) =>
    searchParams.getAll(name).length === 1 ? searchParams.get(name) : null;

  if (searchParams.has("error")) {
    return backToBotPage(
      bot,
      single("error") === "access_denied"
        ? "You chose Cancel, so nothing was connected."
        : "Something went wrong, so nothing was connected.",
    );
  }
  // Every answer we send says who it is from (RFC 9207), so one that does not is not ours.
  const address =
    single("iss") === mcpOrigin()
      ? openBotWith(bot, single("code") ?? "")
      : null;
  return address
    ? openTelegramPage(address)
    : backToBotPage(
        bot,
        "This link is not complete, so nothing was connected.",
        400,
      );
}
