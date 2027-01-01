# FreshWeek

![commits](https://img.shields.io/github/commit-activity/t/sssplash6/freshweek) · live at [freshweek.org](https://www.freshweek.org)

**The problem.** Freshman Academy's team works in departments toward weekly and monthly goals, owes daily reports, and pays small fines for missed deadlines and skipped meetings. Goals, reports, fines, bonuses and pay had no shared home, so progress was hard to see and every month's pay had to be pieced together.

**The idea.** One place where each person writes their goals down, progress comes from work actually checked off, and the rules (deadlines, fines, bonuses) are applied by the app instead of by memory.

**What it does now.**

- Weekly and monthly goals split into subtasks, with progress computed from what is done. Closing a period asks for a reflection on what was left unfinished.
- Submission deadlines, daily reports to a lead, meetings and attendance, and tasks assigned or delegated between colleagues.
- Fines, waivers and bonuses, applied by the rules and shown plainly.
- Department and team views, colleague reports and feedback, and a planner for marketing content.
- Monthly payroll: each person submits, the lead confirms, and accounting gets a sheet view and PDFs.
- Mentors paid by the hour don't type a salary: it is their sessions logged in [Freshlog](https://github.com/sssplash6/freshlog), billed once each, with corrections carried to the next request and changes approved by their lead (`src/lib/hoursPay.ts`, `src/lib/hoursBilling.ts`). Only mentors with a Freshlog rate: department leads, finance, tech and everyone else file a typed salary as before. Off unless `FRESHLOG_URL` and `FRESHLOG_API_SECRET` are set.
- People an admin has turned it on for (`/admin`, Claude and ChatGPT) can use FreshWeek from their own Claude, ChatGPT or other AI app, as themselves and with their own permissions (`src/lib/mcp`, set up at `/connect`). Off unless `MCP_ENABLED` is `1`, and then off for everybody until an admin turns it on for them. The payout details in the payroll form are never sent through it, in either direction. See [Card and bank numbers](#card-and-bank-numbers-in-other-text) for the ones people type elsewhere.

**Stack:** Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS 4, Prisma 7 + PostgreSQL, Auth.js v5 (Google), Resend for email. Deployed on Render (`render.yaml`).

## Run it

```bash
npm install
createdb freshman_weekly
cp .env.example .env    # DATABASE_URL, AUTH_SECRET (npx auth secret), AUTH_GOOGLE_ID, AUTH_GOOGLE_SECRET
npm run db:migrate
npm run dev             # http://localhost:3000
```

Tests run against a throwaway Postgres: see [`src/test/README.md`](src/test/README.md), then `npm test`.

The Google OAuth client needs the redirect URI `http://localhost:3000/api/auth/callback/google`. Product and design rules: [`PRODUCT.md`](PRODUCT.md).

The Claude and ChatGPT connector reads five variables, all blank by default:

| Variable | What it does |
| --- | --- |
| `MCP_ENABLED` | `1` turns the connector on. Nobody can use it until an admin turns it on for them in the Admin panel. With anything else `/mcp`, `/oauth`, `/connect` and its `/.well-known` documents are 404s. `AUTH_URL` must then be the address people really use, because it is the connector's address too. |
| `MCP_ORIGIN` | The address the site answers on, where `AUTH_URL` only redirects to it. Blank means `AUTH_URL`, which is right for www.freshweek.org. Changing it later ends every connection. |
| `MCP_CLIENT_HOSTS` | More hosts whose AI apps may ask to connect, comma separated, besides those of the apps in `src/lib/mcp/oauth/apps.ts`. |
| `MCP_STATIC_CLIENT_ID` | One client id set up by hand, for an app that has no client document of its own and cannot register itself. It may still only send people back to one of the apps in that list or their own computer. |
| `MCP_TELEGRAM_BOT` | Username of the staff's Telegram bot, without the @. Lets it connect, and turns on `/connect/telegram`, the page that passes people back to it. Blank also stops the connections it has, until it is set again. |

### Card and bank numbers in other text

The payout fields themselves are never given to an app or taken from one. People also type such numbers into notes, reports and tasks, and there [`src/lib/mcp/cards.ts`](src/lib/mcp/cards.ts) goes by their shape: it puts `[number hidden]` in an answer, and refuses a change that carries one. It is a net and not a guarantee.

It catches, in any script, with spaces, dashes, dots, slashes or line breaks between the digits, or with nothing between them:

- **Cards.** Uzcard and Humo (`8600`, `9860`, `5614`) with 16 digits. Visa, Mastercard, Amex, UnionPay and Discover by length, first digits and check digit. Any four groups of four digits. Also with letters touching (`UZCARD8600…`, `8600…USD`), and with `+`, `=` or `~` between four groups of four.
- **Accounts in Uzbekistan**, 20 digits: those starting `2020` to `2022` in any groups, and any other in groups of three digits or more on average, when the digits for the currency are one in use (`22618 840 9 00123456 001`). A comma or line break inside the second kind hides it from the net.
- **Any unbroken number** of 16 to 34 digits that no letter touches.
- **IBANs**, by their check digits.
- **SWIFT codes** after the word SWIFT, BIC or СВИФТ, and those of banks in Uzbekistan (`…UZ22`, `…UZ2X`) anywhere.

It does not catch: account numbers under 16 digits (many abroad), foreign SWIFT codes on their own, bank codes (MFO), crypto wallets, a number split over two fields, one written in words, or one in a picture or PDF. Links, ids and dates are left alone, so a number inside a link stays.

### AI apps that may connect

[`src/lib/mcp/oauth/apps.ts`](src/lib/mcp/oauth/apps.ts) lists them, and everything else reads that list. An app gets in by one of these:

- **A client document.** Its `client_id` is the address of a file that describes it, and the entry names that address.
- **Registration** (RFC 7591, `/oauth/register`), when the entry names no document. Nothing is stored: the `client_id` we hand out is a signed record that asks for new connections for 90 days. Connections already made are not touched when it runs out. A new `AUTH_SECRET` ends all registrations at once, and every instance must have the same one.
  The app does not limit how often anybody registers. If it ever needs a limit, set it in the proxy in front, which knows the caller's real address.
- **On the person's own computer**, any program may register without being on the list. The consent page says that is where the person goes back to, and shows the name as the program's own claim.

To add one, find its exact redirect address and, if it has one, its document, **in what its maker publishes** and not in somebody's blog. An address on the web that passes the person on to a program on their computer is written `{ via: … }`, so that the consent page warns as it does for a program. Add an entry, with `address: "compact"` if it takes fewer tools than we have, and a line in `apps.test.ts`. Then connect with it once and compare with the `[mcp] connected:` line in the log.

Leave an app out when its address is different for each connection on a host it shares with others (the Gemini app and Copilot Studio, as of December 2026): allowing the host would let anybody with an account there receive the codes. `/connect` names the apps from the same list.
