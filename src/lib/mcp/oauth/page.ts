import { mcpOrigin } from "@/lib/mcp/config";
import { goesToProgram, isLoopback } from "@/lib/mcp/oauth/apps";
import { appName } from "@/lib/mcp/oauth/clients";
import type { AuthorizeRequest } from "@/lib/mcp/oauth/request";
import { STAFF_BOT_ID } from "@/lib/mcp/oauth/telegram";

/**
 * The page that asks a person whether an AI app may use FreshWeek as them, and
 * the page that says why it was not asked.
 *
 * Written out by hand, because its headers are half of what it does and a React
 * page cannot set its own. The colours are globals.css's, both themes;
 * it follows the system's theme, since it may run no script to read a choice.
 */

/** `text` made safe between tags and inside a quoted attribute. */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * Never framed, so a tap meant for something else cannot press Connect; never
 * kept; loads and runs nothing.
 *
 * There is no `form-action` on purpose. The form posts here, but the answer to it
 * sends the browser to the app, and Chrome holds every hop after that to the same
 * list: the day an app's own address passed people on to a second one, Connect
 * would do nothing and say nothing. The page has one form, written below, and
 * everything put into it is escaped.
 *
 * There is no Cross-Origin-Opener-Policy either. The apps open this in a window
 * of their own and wait for it to come back, and that header would cut the window
 * off from them. The page holds no code, so there is nothing for an opener to
 * read. The referrer is `same-origin` and not `no-referrer`, because the latter
 * makes a browser send `Origin: null` with the form, which the route refuses.
 */
const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

const STYLE = `
:root{color-scheme:light dark;--canvas:#f4f5f6;--surface:#fff;--line:#e5e6e8;--fill:#e7eef5;--brand:#124b84;--on-brand:#fff;--ink:#1a2733;--muted:#6b7480;--warn:#fdebcf;--warn-ink:#8f4208}
@media (prefers-color-scheme:dark){:root{--canvas:#0d1219;--surface:#161d26;--line:#29323d;--fill:#17293d;--brand:#3d84c9;--on-brand:#fff;--ink:#e7ebf0;--muted:#98a2b0;--warn:#33240f;--warn-ink:#f0a44e}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;background:var(--canvas);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,Inter,system-ui,sans-serif}
main{width:100%;max-width:26rem;background:var(--surface);border-radius:24px;padding:28px 24px;box-shadow:0 1px 3px rgb(0 0 0/.08)}
.mark{color:var(--brand);font-weight:700}
h1{margin:16px 0 0;font-size:24px;line-height:1.2;letter-spacing:-.01em}
p{margin:10px 0 0;color:var(--muted)}
dl{margin:20px 0 0;border-top:1px solid var(--line)}
dl div{padding:12px 0;border-bottom:1px solid var(--line)}
dt{font-size:13px;color:var(--muted)}
dd{margin:2px 0 0;font-weight:600;overflow-wrap:anywhere}
dd span{display:block;font-weight:400;font-size:13px;color:var(--muted)}
fieldset{margin:20px 0 0;padding:0;border:0}
legend{padding:0;font-weight:600}
label{display:flex;gap:12px;align-items:flex-start;padding:10px 0}
label span{display:block;font-size:13px;color:var(--muted)}
input[type=checkbox]{width:20px;height:20px;margin:1px 0 0;flex:none;accent-color:var(--brand)}
.warn{margin-top:20px;padding:12px 14px;border-radius:12px;background:var(--warn);color:var(--warn-ink);font-size:13px}
.actions{display:grid;gap:8px;margin-top:20px}
button,.button{display:block;width:100%;min-height:44px;padding:10px 16px;border:0;border-radius:12px;font:inherit;font-weight:600;text-align:center;text-decoration:none;cursor:pointer}
.primary{background:var(--brand);color:var(--on-brand)}
.secondary{background:var(--fill);color:var(--brand)}
a{color:var(--brand);font-weight:600;text-decoration:none}
:focus-visible{outline:2px solid var(--brand);outline-offset:2px}
.note{font-size:13px}`;

const html = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)} · FreshWeek</title><style>${STYLE}</style></head><body><main><div class="mark">FreshWeek</div>${body}</main></body></html>`;

/** Something is wrong, and it is said here. `switchTo`, when another account is the way out. */
export function problemPage(
  message: string,
  { status = 400, switchTo }: { status?: number; switchTo?: string } = {},
): Response {
  const title = "Not connected";
  return new Response(
    html(
      title,
      `<h1>${title}</h1><p>${escapeHtml(message)}</p>
<div class="actions">${switchTo ? `<a class="button primary" href="${escapeHtml(switchTo)}">Use another account</a>` : ""}<a class="button secondary" href="/">Go to FreshWeek</a></div>`,
    ),
    { status, headers: HEADERS },
  );
}

/**
 * Offered when the app is connected already and may make changes. Ticked for an
 * app on the web, where connecting again leaves nobody using the first one. A
 * program on a computer may well be on two of them, under one id, so there the
 * person has to say.
 *
 * `onlyByName` is for an app that registered itself. Its last connection is told
 * by the name it gave, which another app may have given too, and that is said.
 */
const endEarlier = (
  app: string,
  { program, onlyByName }: { program: boolean; onlyByName: boolean },
): string =>
  `<fieldset><legend>Connected already</legend>
<label><input type="checkbox" name="end_earlier" value="1"${program ? "" : " checked"}><div>End ${onlyByName ? "the" : "its"} earlier connection<span>${onlyByName ? "An app that gives itself the same name" : escapeHtml(app)} has one that can make changes, and still can unless you end it.${program ? " Leave this unticked if that is on another computer." : ""}</span></div></label>
</fieldset>`;

/**
 * The question itself.
 *
 * The app is named by its HOST, which it cannot choose: what it calls itself is
 * only its word, so that is shown as such. One that registered itself has its
 * name in a row of its own, and one that says where the person goes next, which
 * is all there is to know it by.
 *
 * Both choices are on the page, and looking things up cannot be unticked, since a
 * connection that may not read is no connection. Making changes starts unticked:
 * it is the person's to ask for, and not theirs to notice.
 *
 * Every page says to go on only if one started this oneself. Anybody can begin to
 * connect an app in an account of their own, stop at this address and send it to
 * somebody else, whose FreshWeek that account would then have. Nothing here can
 * tell, so the person is told.
 */
export function consentPage(
  request: AuthorizeRequest,
  user: { name: string | null; email: string | null },
  {
    action,
    token,
    switchTo,
    canChangeAlready,
  }: {
    action: string;
    token: string;
    switchTo: string;
    /** It has a connection already that may make changes, which this one would not end by itself. */
    canChangeAlready: boolean;
  },
): Response {
  const { client, redirectUri, asksToWrite } = request;
  const app = appName(client.host);
  const inSentence = app.startsWith("An ") ? "This app" : app;
  const bot = client.id === STAFF_BOT_ID;
  // A name of only spaces is no name.
  const name = user.name?.trim();
  const email = user.email ?? "No email address";
  const local = isLoopback(redirectUri);
  const program = goesToProgram(redirectUri);
  const claimed = client.name !== app ? client.name : null;
  const beside = bot
    ? client.name
    : client.registered
      ? null
      : [client.host, claimed ? `calls itself “${claimed}”` : null]
          .filter(Boolean)
          .join(" · ");

  const body = `<h1>Connect ${escapeHtml(app.replace(/^An /, "an "))} to FreshWeek?</h1>
<p>${escapeHtml(inSentence)} will use FreshWeek as you: it can see what you can see and nothing more. What it reads is sent to it. The card or bank details you are paid to are left out.</p>
<dl>
<div><dt>App</dt><dd>${escapeHtml(app)}${beside ? `<span>${escapeHtml(beside)}</span>` : ""}</dd></div>
${client.registered && claimed ? `<div><dt>Name it gives itself (not checked)</dt><dd>${escapeHtml(claimed)}</dd></div>` : ""}
${client.registered ? `<div><dt>Sends you back to</dt><dd>${local ? "A program on this computer" : escapeHtml(client.host)}</dd></div>` : ""}
<div><dt>Your account</dt><dd>${escapeHtml(name || email)}${name ? `<span>${escapeHtml(email)}</span>` : ""}<span><a href="${escapeHtml(switchTo)}">Use another account</a></span></dd></div>
</dl>
<form method="post" action="${escapeHtml(action)}">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<fieldset><legend>What it may do</legend>
<label><input type="checkbox" checked disabled><div>Look things up<span>Read the pages you can open.</span></div></label>
${asksToWrite ? `<label><input type="checkbox" name="write" value="1"><div>Make changes for me<span>Add, edit, send and delete, as you can on the website. It is done in your name.</span></div></label>` : ""}
</fieldset>
${canChangeAlready ? endEarlier(inSentence, { program, onlyByName: client.registered === true && client.name !== null }) : ""}
<div class="warn">${
    bot
      ? "Only agree if you opened this yourself from the bot a moment ago, never from a link somebody sent you. Never send the link or the code on to anybody."
      : `${program ? `This goes back to a program on this computer${local ? "" : `, by way of ${escapeHtml(new URL(redirectUri).hostname)}`}. ` : ""}Only agree if you started this yourself a moment ago. Never use a link somebody sent you.`
  }</div>
<div class="actions"><button class="primary" name="decision" value="allow">Connect</button><button class="secondary" name="decision" value="deny">Cancel</button></div>
</form>
<p class="note">You can disconnect it whenever you like at ${escapeHtml(new URL(mcpOrigin()).host)}/connect.</p>`;
  return new Response(html(`Connect ${app.replace(/^An /, "an ")}`, body), {
    headers: HEADERS,
  });
}

/**
 * The page the staff bot's people come back to, at /connect/telegram. The address
 * it was opened at holds the code, so nothing here may send that on: no referrer
 * to Telegram, and no form.
 */
const TELEGRAM_HEADERS = {
  ...HEADERS,
  "Content-Security-Policy": `${HEADERS["Content-Security-Policy"]}; form-action 'none'`,
  "Referrer-Policy": "no-referrer",
};

/** `address` is the whole of `https://t.me/<bot>?start=…`, made by `openBotWith`. */
export function openTelegramPage(address: string): Response {
  return new Response(
    html(
      "Open Telegram",
      `<h1>One more step</h1><p>Open Telegram and press Start there. The bot then connects your FreshWeek account.</p>
<div class="warn">Only press this if you started it yourself in Telegram a moment ago. Never send the code to anybody.</div>
<div class="actions"><a class="button primary" rel="noreferrer" href="${escapeHtml(address)}">Open Telegram</a></div>`,
    ),
    { headers: TELEGRAM_HEADERS },
  );
}

/** Nothing was connected. The way back carries nothing. */
export function backToBotPage(
  bot: string,
  message: string,
  status = 200,
): Response {
  const title = "Not connected";
  return new Response(
    html(
      title,
      `<h1>${title}</h1><p>${escapeHtml(message)} To try again, start from the bot.</p>
<div class="actions"><a class="button secondary" rel="noreferrer" href="${escapeHtml(`https://t.me/${bot}`)}">Back to the bot</a></div>`,
    ),
    { status, headers: TELEGRAM_HEADERS },
  );
}
