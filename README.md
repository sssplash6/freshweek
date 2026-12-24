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
- Everyone can use FreshWeek from their own Claude or ChatGPT, as themselves and with their own permissions (`src/lib/mcp`, set up at `/connect`). Card and bank details never go through it. Off unless `MCP_ENABLED` is `1`.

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

The Claude and ChatGPT connector reads three variables, all blank by default:

| Variable | What it does |
| --- | --- |
| `MCP_ENABLED` | `1` turns the connector on. With anything else `/mcp`, `/oauth`, `/connect` and its `/.well-known` documents are 404s. `AUTH_URL` must then be the address people really use, because it is the connector's address too. |
| `MCP_CLIENT_HOSTS` | More hosts whose AI apps may ask to connect, comma separated, besides Claude's and ChatGPT's. |
| `MCP_STATIC_CLIENT_ID` | One client id set up by hand, for an app with no client document of its own. It may still only send people back to Claude, ChatGPT or their own computer. |
