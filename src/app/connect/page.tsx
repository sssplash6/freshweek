import type { Metadata } from "next";

export const metadata: Metadata = { title: "Claude and ChatGPT" };
import { notFound, redirect } from "next/navigation";
import { tashkentTodayYmd } from "@/lib/dailyReportTypes";
import { formatDateTimeTz, formatYmd } from "@/lib/dates";
import { mcpEnabled, resourceUrl } from "@/lib/mcp/config";
import { AI_APPS, type AiApp } from "@/lib/mcp/oauth/apps";
import { appName } from "@/lib/mcp/oauth/clients";
import { liveGrants, mayWrite, NOT_ON } from "@/lib/mcp/oauth/grants";
import { gateFor, personAtBrowser } from "@/lib/mcp/oauth/person";
import { looksRegistered } from "@/lib/mcp/oauth/registration";
import { STAFF_BOT_ID, telegramBot } from "@/lib/mcp/oauth/telegram";
import { signInAgainFor } from "@/lib/safe-next";
import { BackLink } from "@/app/_components/BackLink";
import { CopyButton } from "./_components/CopyButton";
import { DisconnectButton } from "./_components/DisconnectButton";

/**
 * How to use FreshWeek from your own Claude or ChatGPT, and which of them can.
 *
 * What you connected comes first once there is something: that is what somebody
 * comes back for, and the steps are read once.
 *
 * There is no loading.tsx here on purpose. With one, the redirect to sign in
 * would arrive inside a page that already answered 200.
 */
export default async function ConnectPage() {
  if (!mcpEnabled()) notFound();
  const user = await personAtBrowser();
  if (!user) redirect(signInAgainFor("/connect"));
  const gate = await gateFor(user, "/connect");
  if (gate) redirect(gate);

  const grants = await liveGrants(user.id);
  const address = resourceUrl("full");
  const bot = telegramBot();

  return (
    <main className="page-wrap">
      <header className="page-head">
        <div>
          <h1 className="page-title">Claude and ChatGPT</h1>
          <p className="mt-1 max-w-2xl text-sm text-muted-fg">
            Use FreshWeek from your own Claude or ChatGPT: ask about your work
            there, or have it done. It acts as you and can do only what you can
            do here. The card or bank details you are paid to stay on the
            website.
          </p>
        </div>
        <BackLink href="/profile" label="Your profile" />
      </header>

      <div className="flex max-w-3xl flex-col gap-4">
        {!user.aiAccess && (
          <p className="panel text-sm font-medium text-ink">
            {NOT_ON} You can connect an app once it is.
          </p>
        )}

        <div className="panel">
          <h2 className="sec-title">Your connector address</h2>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <code className="min-w-0 flex-1 break-all rounded-lg bg-canvas px-3 py-2 text-sm text-ink">
              {address}
            </code>
            <CopyButton value={address} label="Copy address" />
          </div>
          <p className="mt-2 text-xs text-muted-fg">
            The same for everybody. You sign in as yourself when you connect.
          </p>
        </div>

        {grants.length > 0 && (
          <section className="panel">
            <h2 className="sec-title">Connected apps</h2>
            <ul className="mt-2 flex flex-col">
              {grants.map((grant) => (
                <li
                  key={grant.id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line/60 py-3 last:border-0"
                >
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-sm font-medium text-ink">
                      {appName(grant.clientHost)}
                    </p>
                    {/* Two programs on one computer have the same line above, and only their own word to tell them apart. */}
                    {grant.clientName &&
                      (grant.clientId === STAFF_BOT_ID ||
                        looksRegistered(grant.clientId)) && (
                        <p className="mt-0.5 break-words text-xs text-muted-fg">
                          {grant.clientId === STAFF_BOT_ID
                            ? grant.clientName
                            : `Name it gives itself: ${grant.clientName}`}
                        </p>
                      )}
                    <p className="mt-0.5 text-xs text-muted-fg">
                      {mayWrite(grant.scope)
                        ? "Looks things up and makes changes"
                        : "Looks things up only"}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-fg">
                      {grant.lastUsedAt
                        ? `Last used ${formatDateTimeTz(grant.lastUsedAt)}`
                        : "Not used yet"}
                      {" · "}
                      {`Connected ${formatYmd(tashkentTodayYmd(grant.createdAt))}`}
                    </p>
                  </div>
                  <DisconnectButton
                    grantId={grant.id}
                    app={appName(grant.clientHost)}
                  />
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Written for one person with a plan of their own: nobody here has an
            admin who adds it for them. Menus are named loosely where the
            products keep renaming them. */}
        <section className="panel">
          <h2 className="sec-title">In Claude</h2>
          <Steps>
            <li>
              On a computer, open claude.ai and go to Settings, then Connectors.
            </li>
            <li>
              Press Add custom connector. Name it FreshWeek and paste the
              address above.
            </li>
            <li>
              Press Connect beside it. FreshWeek opens: sign in with the Google
              account you use here.
            </li>
            <li>
              Check what Claude may do and press Connect. {TICK_FIRST} Then ask
              it something, like &ldquo;What&rsquo;s new in FreshWeek?&rdquo;
            </li>
          </Steps>
          <p className="mt-3 text-xs text-muted-fg">
            You do this once. It then works in Claude on your phone too. A free
            plan has room for one connector.
          </p>
        </section>

        <section className="panel">
          <h2 className="sec-title">In ChatGPT</h2>
          <Steps>
            <li>
              On a computer, open chatgpt.com and go to Settings, then Apps or
              Connectors.
            </li>
            <li>
              Add a new one, name it FreshWeek and paste the address above. If
              there is no button for it, look under Advanced and turn on
              Developer mode first.
            </li>
            <li>
              If it asks how you sign in, choose OAuth and leave the rest as it
              is.
            </li>
            <li>
              Sign in with the Google account you use here, check what ChatGPT
              may do and press Connect. {TICK_FIRST}
            </li>
          </Steps>
          <p className="mt-3 text-xs text-muted-fg">
            Not every ChatGPT plan lets you add one. If yours doesn&rsquo;t, use
            Claude.
          </p>
        </section>

        <section className="panel">
          <h2 className="sec-title">In another AI app</h2>
          <Steps>
            <li>
              In the app&rsquo;s settings, find where it adds a connector. It
              may be called an MCP server.
            </li>
            <li>
              Name it FreshWeek and paste an address. {appList("full")} take the
              one at the top of this page. {appList("compact")} take the short
              version below.
            </li>
            <li>
              If it asks how you sign in, choose OAuth. Leave the client ID and
              secret empty.
            </li>
            <li>
              Sign in with the Google account you use here, check what it may do
              and press Connect. {TICK_FIRST}
            </li>
          </Steps>
          <h3 className="mt-4 text-sm font-semibold text-ink">Short version</h3>
          <p className="mt-1 text-sm text-muted-fg">
            The same tools behind a shorter list, for the apps that need it, or
            any that has trouble with the first address.
          </p>
          <code className="mt-2 block break-all rounded-lg bg-canvas px-3 py-2 text-sm text-ink">
            {resourceUrl("compact")}
          </code>
          <p className="mt-3 text-xs text-muted-fg">
            {AI_APPS.filter((app) => app.needs).map(
              (app) => `${app.name} needs ${app.needs}. `,
            )}
            Any other app that runs on your computer can connect the same way.
            One that runs on the web has to be named here.
          </p>
        </section>

        {bot && (
          <section className="panel">
            <h2 className="sec-title">In Telegram</h2>
            <Steps>
              <li>
                Open{" "}
                <a
                  href={`https://t.me/${bot}`}
                  target="_blank"
                  rel="noreferrer"
                  className="font-semibold text-brand hover:underline"
                >
                  @{bot}
                </a>{" "}
                and press Start.
              </li>
              <li>Choose Connect FreshWeek and open the link it gives you.</li>
              <li>
                Sign in with the Google account you use here, check what the bot
                may do and press Connect. {TICK_FIRST}
              </li>
              <li>
                Press Open Telegram, then Start. Now write to it as you would to
                a colleague.
              </li>
            </Steps>
            <p className="mt-3 text-xs text-muted-fg">
              The link is yours alone. Never send it, or the code in it, to
              anybody.
            </p>
          </section>
        )}
      </div>
    </main>
  );
}

/** The box starts unticked on the consent page (lib/mcp/oauth/page.ts). */
const TICK_FIRST =
  "To have it do things for you too, tick Make changes for me first.";

/** The apps that take this address, as a list in a sentence. The two with steps of their own are left out. */
const appList = (address: AiApp["address"]): string =>
  new Intl.ListFormat("en").format(
    AI_APPS.filter(
      (app) =>
        app.address === address &&
        app.name !== "Claude" &&
        app.name !== "ChatGPT",
    ).map((app) => app.name),
  );

function Steps({ children }: { children: React.ReactNode }) {
  return (
    <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm text-muted-fg marker:font-semibold marker:text-ink">
      {children}
    </ol>
  );
}
