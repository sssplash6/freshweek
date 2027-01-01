import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET as telegramPage } from "@/app/connect/telegram/route";
import { GET as authorize, POST as decide } from "@/app/oauth/authorize/route";
import { POST as registerRoute } from "@/app/oauth/register/route";
import { POST as revokeRoute } from "@/app/oauth/revoke/route";
import {
  OPTIONS as tokenPreflight,
  POST as tokenRoute,
} from "@/app/oauth/token/route";
import { deleteUser, setAiAccess } from "@/app/admin/actions";
import { disconnectApp } from "@/app/connect/actions";
import { deleteMemberAccount, rejectSignup } from "@/app/department/actions";
import { redirectTarget } from "@/lib/mcp/define";
import {
  forgetHits,
  MAX_KEYS,
  REFRESHES_PER_MINUTE,
  remembered,
  take,
  TOKEN_FAILURES_PER_MINUTE,
} from "@/lib/mcp/limits";
import { forgetClients } from "@/lib/mcp/oauth/clients";
import {
  ACCESS_TTL_SECONDS,
  CODE_TTL_SECONDS,
  endAiAccess,
  GRACE_SECONDS,
  issueAuthCode,
  liveGrants,
  redeemAuthCode,
  refreshTokens,
  userForAccess,
  type TokenSet,
} from "@/lib/mcp/oauth/grants";
import { register, REGISTRATION_DAYS } from "@/lib/mcp/oauth/registration";
import { prisma } from "@/lib/prisma";
import { session, signIn } from "@/test/auth";
import { anEmail, aPerson } from "@/test/mcp";
import type { User } from "@/generated/prisma/client";

vi.mock("@/auth", () => import("@/test/auth"));
vi.mock("@/auth.config", () => ({ googleEnabled: true }));
vi.mock("next/cache", () => ({ revalidatePath() {} }));

/** The app's own document, without a network. */
const fetchDocument = vi.hoisted(() => vi.fn());
vi.mock("@/lib/mcp/oauth/client-document", () => ({
  fetchClientDocument: fetchDocument,
}));

const DAY = 24 * 60 * 60 * 1000;
/** Who the website has signed in. */
const signedIn = (user: { id: string; email?: string | null } | null) =>
  session.mockResolvedValue(
    user && {
      user: { id: user.id, email: user.email },
      expires: "2100-01-01T00:00:00Z",
    },
  );

const ORIGIN = "https://week.test";
const CLIENT = "https://claude.ai/oauth/mcp-client-metadata";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const RESOURCE = `${ORIGIN}/mcp`;
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"; // RFC 7636, appendix B
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

beforeEach(() => {
  vi.stubEnv("MCP_ENABLED", "1");
  vi.stubEnv("AUTH_URL", ORIGIN);
  vi.stubEnv("AUTH_SECRET", "a secret for the tests");
  vi.stubEnv("MCP_STATIC_CLIENT_ID", "");
  vi.stubEnv("MCP_CLIENT_HOSTS", "");
  signedIn(null);
  signIn.mockReset();
  signIn.mockResolvedValue(new Response("google"));
  vi.stubEnv("ADMIN_EMAILS", "");
  forgetClients();
  forgetHits();
  fetchDocument.mockReset();
  fetchDocument.mockImplementation(async (url: string) => ({
    body: {
      client_id: url,
      client_name: "Claude",
      redirect_uris: [
        CALLBACK,
        "http://localhost/callback",
        "http://127.0.0.1/callback",
      ],
      token_endpoint_auth_method: "none",
    },
    maxAgeSeconds: null,
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

const ASK = {
  response_type: "code",
  client_id: CLIENT,
  redirect_uri: CALLBACK,
  code_challenge: CHALLENGE,
  code_challenge_method: "S256",
  resource: RESOURCE,
  scope: "read write offline_access",
  state: "a+b/c= d",
};
type Params = Record<string, string | null>;
const addressOf = (changes: Params = {}) => {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries({ ...ASK, ...changes }))
    if (value !== null) query.set(name, value);
  return `${ORIGIN}/oauth/authorize?${query}`;
};
const open = (changes: Params = {}, headers: HeadersInit = {}) =>
  authorize(new Request(addressOf(changes), { headers }));

/** What a redirect back says: null when the answer was a page. */
function sentBack(res: Response) {
  const location = res.headers.get("location");
  if (!location) return null;
  const url = new URL(location);
  return {
    to: url.origin + url.pathname,
    ...Object.fromEntries(url.searchParams),
  };
}

const hidden = (page: string, name: string) =>
  new RegExp(`name="${name}" value="([^"]*)"`)
    .exec(page)?.[1]
    .replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)));

/** Press a button on the page `open` drew. */
async function press(
  decision: string | null,
  {
    changes = {},
    token,
    write = true,
    endEarlier = false,
    headers = { Origin: ORIGIN } as HeadersInit,
  }: {
    changes?: Params;
    token?: string;
    write?: boolean;
    endEarlier?: boolean;
    headers?: HeadersInit;
  } = {},
) {
  const form = new URLSearchParams();
  form.set(
    "token",
    token ?? hidden(await (await open(changes)).text(), "token") ?? "",
  );
  if (decision) form.set("decision", decision);
  if (write) form.set("write", "1");
  if (endEarlier) form.set("end_earlier", "1");
  return decide(
    new Request(addressOf(changes), { method: "POST", body: form, headers }),
  );
}

const token = (fields: Params, init: RequestInit = {}) =>
  tokenRoute(
    new Request(`${ORIGIN}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams(
        Object.entries(fields).filter(
          (f): f is [string, string] => f[1] !== null,
        ),
      ),
      ...init,
    }),
  );
const exchange = (code: string, changes: Params = {}) =>
  token({
    grant_type: "authorization_code",
    client_id: CLIENT,
    code,
    redirect_uri: CALLBACK,
    code_verifier: VERIFIER,
    resource: RESOURCE,
    ...changes,
  });
const refresh = (refresh_token: string, changes: Params = {}) =>
  token({
    grant_type: "refresh_token",
    client_id: CLIENT,
    refresh_token,
    ...changes,
  });

const codeFor = (
  user: User,
  changes: Partial<Parameters<typeof issueAuthCode>[0]> = {},
  now?: Date,
) =>
  issueAuthCode(
    {
      userId: user.id,
      clientId: CLIENT,
      clientHost: "claude.ai",
      clientName: "Claude",
      redirectUri: CALLBACK,
      challenge: CHALLENGE,
      resource: RESOURCE,
      scope: "read write",
      ...changes,
    },
    now,
  );
const redeem = async (code: string, now?: Date) => {
  const result = await redeemAuthCode(
    {
      code,
      clientId: CLIENT,
      redirectUri: CALLBACK,
      verifier: VERIFIER,
      resource: null,
    },
    now,
  );
  if ("error" in result) throw new Error(result.error);
  return result;
};
const connect = async (user: User, now?: Date): Promise<TokenSet> =>
  redeem(await codeFor(user, {}, now), now);
/** A connection some other app has with them. */
const connectAs = async (user: User, clientId: string): Promise<TokenSet> => {
  const clientHost = new URL(clientId).host;
  const code = await codeFor(user, { clientId, clientHost });
  const res = await exchange(code, { client_id: clientId });
  const { access_token, refresh_token, expires_in, scope } = await res.json();
  return {
    accessToken: access_token,
    refreshToken: refresh_token,
    expiresIn: expires_in,
    scope,
  };
};
const works = async (accessToken: string, now?: Date) =>
  (await userForAccess(accessToken, RESOURCE, now)) !== null;
const errorOf = async (res: Response) => [res.status, (await res.json()).error];

describe("connecting, from the page to a token", () => {
  it("asks, and hands a code back that becomes a pair of tokens", async () => {
    const m = await aPerson({ name: "Test Person" });
    signedIn(m);
    const page = await open();
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("claude.ai");
    expect(html).toContain("Test Person");
    expect(html).toContain(m.email!);
    expect(await prisma.mcpAuthCode.count()).toBe(0);

    const back = sentBack(await press("allow"))!;
    expect(back).toMatchObject({ to: CALLBACK, state: ASK.state, iss: ORIGIN });

    const res = await exchange((back as Record<string, string>).code);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: "read write",
    });
    expect((await userForAccess(body.access_token, RESOURCE))?.user.id).toBe(
      m.id,
    );

    // Nothing that opens a door is in the database as it was issued.
    const stored = JSON.stringify([
      await prisma.mcpToken.findMany(),
      await prisma.mcpAuthCode.findMany(),
      await prisma.mcpGrant.findMany(),
    ]);
    for (const secret of [
      body.access_token,
      body.refresh_token,
      (back as Record<string, string>).code,
    ])
      expect(stored).not.toContain(secret);
    expect(body.access_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("gives only `read` when the box is unticked, or was never offered", async () => {
    signedIn(await aPerson());
    const scopeAfter = async (res: Response) =>
      (
        await (
          await exchange((sentBack(res) as Record<string, string>).code)
        ).json()
      ).scope;
    expect(await scopeAfter(await press("allow", { write: false }))).toBe(
      "read",
    );
    // The page did not offer it, so a field somebody added is not a yes.
    expect(await (await open({ scope: "read" })).text()).not.toContain(
      "Make changes for me",
    );
    expect(
      await scopeAfter(await press("allow", { changes: { scope: "read" } })),
    ).toBe("read");
    expect(
      await scopeAfter(await press("allow", { changes: { scope: null } })),
    ).toBe("read write");
  });

  it("takes Cancel for an answer", async () => {
    signedIn(await aPerson());
    expect(sentBack(await press("deny"))).toEqual({
      to: CALLBACK,
      error: "access_denied",
      state: ASK.state,
      iss: ORIGIN,
    });
    expect(sentBack(await press(null))).toMatchObject({
      error: "access_denied",
    });
    expect(await prisma.mcpAuthCode.count()).toBe(0);
  });

  it("leaves making changes unticked, for the person to tick", async () => {
    signedIn(await aPerson());
    const box = /<input[^>]*name="write"[^>]*>/.exec(
      await (await open()).text(),
    )?.[0];
    expect(box).toBeDefined();
    expect(box).not.toContain("checked");
  });

  it("warns about a link somebody sent, whichever app it is for", async () => {
    signedIn(await aPerson());
    vi.stubEnv("MCP_TELEGRAM_BOT", "example_staff_bot");
    for (const changes of <Params[]>[
      {},
      { redirect_uri: "http://localhost:5000/callback" },
      {
        client_id: "freshman-staff-bot",
        redirect_uri: `${ORIGIN}/connect/telegram`,
      },
    ])
      expect(await (await open(changes)).text()).toMatch(
        /Only agree if you (started|opened) this yourself[^<]*a link somebody sent you/,
      );
  });

  it("asks again every time, however often it was agreed", async () => {
    signedIn(await aPerson());
    await press("allow");
    expect(sentBack(await open())).toBeNull();
  });
});

// Without this, somebody who connects again to take changes away is left with
// the first connection, which still makes them.
describe("connecting an app that can make changes already", () => {
  const LOCAL = { redirect_uri: "http://localhost:5000/callback" };
  const box = async (changes: Params = {}) =>
    /<input[^>]*name="end_earlier"[^>]*>/.exec(
      await (await open(changes)).text(),
    )?.[0];
  /** What each token still opens. */
  const stillWork = (...pairs: TokenSet[]) =>
    Promise.all(pairs.map(({ accessToken }) => works(accessToken)));

  it("offers to end that one, and does when the box is ticked", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    const [mine, theirs] = [await connect(m), await connect(other)];
    signedIn(m);
    expect(await box()).toContain("checked");
    const back = sentBack(
      await press("allow", { write: false, endEarlier: true }),
    ) as Record<string, string>;
    // Not before the new one is made.
    expect(await stillWork(mine, theirs)).toEqual([true, true]);
    const { access_token, scope } = await (await exchange(back.code)).json();
    expect(await stillWork(mine, theirs)).toEqual([false, true]);
    expect((await refresh(mine.refreshToken)).status).toBe(400);
    expect([scope, await works(access_token)]).toEqual(["read", true]);
    expect((await liveGrants(m.id)).map((grant) => grant.scope)).toEqual([
      "read",
    ]);
    // That one may only look, so there is nothing to offer the next time.
    expect(await box()).toBeUndefined();
  });

  it("keeps the one there was when the app never makes the new one", async () => {
    const m = await aPerson();
    const mine = await connect(m);
    signedIn(m);
    const back = sentBack(await press("allow", { endEarlier: true })) as Record<
      string,
      string
    >;
    expect(
      (await exchange(back.code, { code_verifier: "w".repeat(43) })).status,
    ).toBe(400);
    const late = await codeFor(
      m,
      { endEarlier: true },
      new Date(Date.now() - (CODE_TTL_SECONDS + 1) * 1000),
    );
    expect((await exchange(late)).status).toBe(400);
    expect(await stillWork(mine)).toEqual([true]);
  });

  it("leaves one made after the person agreed", async () => {
    const m = await aPerson();
    const code = await codeFor(
      m,
      { endEarlier: true },
      new Date(Date.now() - 60_000),
    );
    const since = await connect(m);
    expect((await exchange(code)).status).toBe(200);
    expect(await stillWork(since)).toEqual([true]);
  });

  it("ends nothing when it is left, or when the answer was Cancel", async () => {
    const m = await aPerson();
    const mine = await connect(m);
    signedIn(m);
    await press("allow", { write: false });
    await press("deny", { endEarlier: true });
    expect(await stillWork(mine)).toEqual([true]);
  });

  it("does not tick it for a program that may be on two computers", async () => {
    const m = await aPerson();
    await connect(m);
    signedIn(m);
    const local = await box(LOCAL);
    expect(local).toBeDefined();
    expect(local).not.toContain("checked");
  });

  it("is about that app and no other", async () => {
    const m = await aPerson();
    const chatgpt = await connectAs(
      m,
      "https://chatgpt.com/oauth/x/client.json",
    );
    signedIn(m);
    expect(await box()).toBeUndefined();
    await press("allow", { endEarlier: true });
    expect(await stillWork(chatgpt)).toEqual([true]);
  });
});

describe("signing in on the way", () => {
  it("goes to the sign-in page and comes back to the same request", async () => {
    const target = redirectTarget(await open().catch((error) => error))!;
    const next = new URL(target, ORIGIN).searchParams.get("next")!;
    expect(new URL(next, ORIGIN).pathname).toBe("/oauth/authorize");
    expect(Object.fromEntries(new URL(next, ORIGIN).searchParams)).toEqual(ASK);
    // A stranger must not be able to make this server fetch anything.
    expect(fetchDocument).not.toHaveBeenCalled();
  });

  it("offers another account, and does not ask for one for ever", async () => {
    signedIn(await aPerson());
    expect(await (await open()).text()).toContain("prompt=select_account");
    await open({ prompt: "select_account" });
    const [provider, { redirectTo }, params] = signIn.mock
      .calls[0] as unknown as [string, { redirectTo: string }, unknown];
    expect([provider, params]).toEqual([
      "google",
      { prompt: "select_account" },
    ]);
    expect(redirectTo).not.toContain("prompt");
    expect(redirectTo).toContain("code_challenge=");
  });

  it("does not take a token for a person at a browser", async () => {
    const { accessToken } = await connect(await aPerson());
    const headers = { Origin: ORIGIN, Authorization: `Bearer ${accessToken}` };
    expect(redirectTarget(await open({}, headers).catch((e) => e))).toContain(
      "/signin?next=",
    );
    expect((await press("allow", { token: "x", headers })).status).toBe(403);
  });

  it("turns away everybody it has not been turned on for, an admin included", async () => {
    const boss = await aPerson({ ai: false });
    vi.stubEnv("ADMIN_EMAILS", boss.email!);
    for (const person of [await aPerson({ ai: false }), boss]) {
      signedIn(person);
      const res = await open();
      // On a page of its own: the site is open to them, so /onboarding would
      // send them straight back here.
      expect([res.status, res.headers.get("location")]).toEqual([403, null]);
      expect(await res.text()).toContain("turned on for you yet");
      const pressed = await press("allow", { token: "x" });
      expect(pressed.status).toBe(403);
      expect(await pressed.text()).toContain("turned on for you yet");
      // Whatever they came to hold, it opens nothing.
      expect((await exchange(await codeFor(person))).status).toBe(400);
    }
    expect(await prisma.mcpGrant.count()).toBe(0);
    expect(fetchDocument).not.toHaveBeenCalled();
  });

  it("asks whoever is signed in under an address the account no longer has to sign in again", async () => {
    const m = await aPerson();
    signedIn(m);
    const proof = hidden(await (await open()).text(), "token")!;
    await prisma.user.update({
      where: { id: m.id },
      data: { email: anEmail() },
    });
    const sentTo = redirectTarget(await open().catch((e) => e))!;
    expect(sentTo).toContain("/signin?next=");
    // And the sign-in page is shown although the browser still has a session.
    expect(sentTo).toContain("nobody=1");
    expect((await press("allow", { token: proof })).status).toBe(403);
    expect(await prisma.mcpAuthCode.count()).toBe(0);

    // Whoever has the address now, however it is written.
    const now = await prisma.user.findUniqueOrThrow({ where: { id: m.id } });
    signedIn({ id: m.id, email: now.email!.toUpperCase() });
    expect((await open()).status).toBe(200);
  });

  it("sends an account the site holds back to where it is held, with the way here kept", async () => {
    const waiting = await prisma.user.create({
      data: { email: anEmail(), name: "Waiting" },
    });
    const unfinished = await prisma.user.create({
      data: { email: anEmail(), name: "New", approvedAt: new Date() },
    });
    const switchedOn = await prisma.user.create({
      data: {
        email: anEmail(),
        name: "New",
        approvedAt: new Date(),
        aiAccess: true,
      },
    });
    for (const [person, gate] of [
      [waiting, "/pending"],
      [unfinished, "/onboarding"],
      [switchedOn, "/onboarding"],
    ] as const) {
      signedIn(person);
      const target = new URL(
        redirectTarget(await open().catch((e) => e))!,
        ORIGIN,
      );
      expect(target.pathname).toBe(gate);
      expect(target.searchParams.get("next")).toMatch(
        /^\/oauth\/authorize\?.*code_challenge=/,
      );
      expect((await press("allow", { token: "x" })).status).toBe(403);
      await expect(connect(person)).rejects.toThrow("invalid_grant");
    }
    // Anybody can sign up, so these accounts must not make the server fetch either.
    expect(fetchDocument).not.toHaveBeenCalled();
  });

  it("does not know a session whose account is gone", async () => {
    const m = await aPerson();
    signedIn(m);
    await prisma.user.delete({ where: { id: m.id } });
    expect(redirectTarget(await open().catch((e) => e))).toContain("/signin");
  });
});

describe("what is said on our page and never sent anywhere", () => {
  const page = async (changes: Params) => {
    signedIn(await aPerson());
    const res = await open(changes);
    expect(res.headers.get("location")).toBeNull();
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Not connected");
    // The same from the form, which anybody can post.
    expect(
      (
        await decide(
          new Request(addressOf(changes), {
            method: "POST",
            body: new URLSearchParams(),
          }),
        )
      ).headers.get("location"),
    ).toBeNull();
  };

  it.each([
    ["a client nobody knows", "https://evil.example/oauth/client"],
    ["a look-alike host", "https://claude.ai.evil.example/oauth/client"],
    ["a known host, another path", "https://claude.ai/files/oauth/x"],
    ["a path that climbs out", "https://claude.ai/oauth/../files/x"],
    ["plain http", "http://claude.ai/oauth/client"],
    ["another port", "https://claude.ai:8443/oauth/client"],
    ["a name in the address", "https://claude.ai@evil.example/oauth/client"],
    ["a query", "https://claude.ai/oauth/client?x=1"],
    ["a word", "claude"],
    ["nothing", ""],
  ])("%s", (_, client_id) => page({ client_id }));

  it.each([
    ["another site", "https://evil.example/callback"],
    ["Claude's site, another path", "https://claude.ai/anything"],
    ["the callback with more on it", `${CALLBACK}/../x`],
    ["the callback with a query", `${CALLBACK}?next=https://evil.example`],
    ["a ChatGPT id with a slash", "https://chatgpt.com/connector/oauth/a/b"],
    ["another program's address", "http://localhost:4000/steal"],
    ["localhost with a name", "http://localhost@evil.example/callback"],
    ["a script", "javascript:alert(1)"],
    ["nothing", ""],
  ])("a redirect to %s", (_, redirect_uri) => page({ redirect_uri }));

  it("a redirect that is allowed here but is not in the app's document", () =>
    page({
      redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
    }));

  it("a parameter sent twice", async () => {
    signedIn(await aPerson());
    const res = await authorize(
      new Request(
        `${addressOf()}&redirect_uri=${encodeURIComponent("https://evil.example")}`,
      ),
    );
    expect([res.status, res.headers.get("location")]).toEqual([400, null]);
  });
});

describe("what goes back to the app", () => {
  it.each<[string, Params, string]>([
    ["no PKCE", { code_challenge: null }, "invalid_request"],
    ["plain PKCE", { code_challenge_method: "plain" }, "invalid_request"],
    ["PKCE with no method", { code_challenge_method: null }, "invalid_request"],
    [
      "a challenge that is not one",
      { code_challenge: "short" },
      "invalid_request",
    ],
    [
      "the implicit flow",
      { response_type: "token" },
      "unsupported_response_type",
    ],
    ["no resource", { resource: null }, "invalid_target"],
    [
      "somebody else's resource",
      { resource: "https://evil.example/mcp" },
      "invalid_target",
    ],
    [
      "a page of ours that is no resource",
      { resource: `${ORIGIN}/dashboard` },
      "invalid_target",
    ],
  ])("%s", async (_, changes, error) => {
    signedIn(await aPerson());
    expect(sentBack(await open(changes))).toMatchObject({
      to: CALLBACK,
      error,
      state: ASK.state,
      iss: ORIGIN,
    });
  });

  it("reads our address however it was typed", async () => {
    signedIn(await aPerson());
    for (const resource of [
      `${RESOURCE}/`,
      "https://WEEK.test:443/mcp",
      `${RESOURCE}/compact`,
    ]) {
      expect((await open({ resource })).status, resource).toBe(200);
    }
  });
});

describe("the programs on a person's own computer, and the id set up by hand", () => {
  it("lets a loopback address use any port, and warns about it", async () => {
    signedIn(await aPerson());
    for (const redirect_uri of [
      "http://localhost:53187/callback",
      "http://127.0.0.1:9/callback",
    ]) {
      const res = await open({ redirect_uri });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(
        "program on this computer. Only agree if you started this yourself",
      );
      expect(
        sentBack(await press("allow", { changes: { redirect_uri } }))?.to,
      ).toBe(redirect_uri);
    }
    expect(
      (await open({ redirect_uri: "http://localhost:99999/callback" })).status,
    ).toBe(400);
  });

  it("knows the static id only when there is one, and holds it to the same addresses", async () => {
    signedIn(await aPerson());
    expect((await open({ client_id: "by-hand" })).status).toBe(400);
    vi.stubEnv("MCP_STATIC_CLIENT_ID", "by-hand");
    expect((await open({ client_id: "by-hand" })).status).toBe(200);
    expect(
      (
        await open({
          client_id: "by-hand",
          redirect_uri: "https://evil.example/callback",
        })
      ).status,
    ).toBe(400);
    expect(fetchDocument).not.toHaveBeenCalled();
  });

  it("knows an extra host only once it is listed", async () => {
    signedIn(await aPerson());
    const client_id = "https://tools.example/client.json";
    expect((await open({ client_id })).status).toBe(400);
    vi.stubEnv("MCP_CLIENT_HOSTS", "other.example, tools.example");
    expect((await open({ client_id })).status).toBe(200);
  });
});

describe("an app that registered itself", () => {
  const LOCAL = "http://127.0.0.1:33389/mcp-oauth-callback";
  const GROK = "https://grok.com/connectors-oauth-exchange-code/";
  const registered = async (
    redirect_uris: string[],
    client_name = "Some app",
  ) => {
    const body = JSON.stringify({ client_name, redirect_uris });
    const res = await registerRoute(
      new Request(`${ORIGIN}/oauth/register`, {
        method: "POST",
        body,
        headers: { "Content-Type": "application/json" },
      }),
    );
    return (await res.json()).client_id as string;
  };

  it("is asked about like any other, and gets a code and tokens", async () => {
    const m = await aPerson();
    signedIn(m);
    const changes = {
      client_id: await registered([LOCAL]),
      redirect_uri: LOCAL,
    };
    const page = await open(changes);
    expect(page.status).toBe(200);
    expect(await prisma.mcpAuthCode.count()).toBe(0);
    const back = sentBack(
      await press("allow", { changes, write: false }),
    ) as Record<string, string>;
    expect(back).toMatchObject({ to: LOCAL, iss: ORIGIN });
    const { access_token, refresh_token, scope } = await (
      await exchange(back.code, changes)
    ).json();
    expect([scope, await works(access_token)]).toEqual(["read", true]);
    expect(
      (await refresh(refresh_token, { client_id: changes.client_id })).status,
    ).toBe(200);
    expect(fetchDocument).not.toHaveBeenCalled();
    expect(sentBack(await press("deny", { changes }))).toMatchObject({
      to: LOCAL,
      error: "access_denied",
    });
  });

  it("is shown by where the person goes next, and its name as its own claim", async () => {
    signedIn(await aPerson());
    const words = async (redirect_uri: string, name: string) =>
      (
        await (
          await open({
            client_id: await registered([redirect_uri], name),
            redirect_uri,
          })
        ).text()
      ).replace(/<style>[^]*<\/style>/, "");
    const local = await words(LOCAL, "Claude");
    expect(local).toContain("Connect an app on your computer to FreshWeek?");
    expect(local).toContain(
      "Sends you back to</dt><dd>A program on this computer",
    );
    expect(local).toContain(
      "Name it gives itself (not checked)</dt><dd>Claude</dd>",
    );
    expect(local).toContain("Only agree if you started this yourself");
    const web = await words(GROK, "<b>FreshWeek support</b>");
    expect(web).toContain("Connect Grok to FreshWeek?");
    expect(web).toContain("Sends you back to</dt><dd>grok.com");
    expect(web).not.toContain("<b>");
    // Said already, so not said again. And no name can speak for the page.
    expect(await words(GROK, "Grok")).not.toContain("Name it gives itself");
    const sly = await words(
      GROK,
      "Grok\u201d, checked and approved by Freshman Academy. \u201cx",
    );
    expect(sly).toContain(
      "Name it gives itself (not checked)</dt><dd>Grok , checked and approved by Freshman</dd>",
    );
    expect(sly).not.toMatch(/[\u201c\u201d]/);
    // An app with a document is shown as before.
    expect(await (await open()).text()).not.toContain("Sends you back to");
  });

  it("is told on our page when it is no good, and nobody is sent to sign in for it", async () => {
    const id = await registered([LOCAL]);
    for (const changes of [
      { client_id: `${id}x`, redirect_uri: LOCAL },
      { client_id: id, redirect_uri: GROK },
      { client_id: id, redirect_uri: "https://evil.example/callback" },
      { client_id: id, redirect_uri: `${ORIGIN}/connect/telegram` },
    ]) {
      const res = await open(changes);
      expect([res.status, res.headers.get("location")]).toEqual([400, null]);
    }
  });

  it("keeps its connections when its registration runs out, and makes no new ones", async () => {
    const m = await aPerson();
    signedIn(m);
    const start = Date.now();
    const old = register(
      { redirect_uris: [LOCAL] },
      start - REGISTRATION_DAYS * DAY,
    ) as { client_id: string };
    const code = await codeFor(m, {
      clientId: old.client_id,
      clientHost: "127.0.0.1",
      redirectUri: LOCAL,
    });
    const changes = { client_id: old.client_id, redirect_uri: LOCAL };
    const { refresh_token } = await (await exchange(code, changes)).json();
    const again = await refresh(refresh_token, { client_id: old.client_id });
    expect(again.status).toBe(200);
    expect(await works((await again.json()).access_token)).toBe(true);
    const res = await open(changes);
    expect([res.status, await res.text()]).toEqual([
      400,
      expect.stringContaining("too long ago"),
    ]);
  });

  it("is offered to end the connection it made before, though it has a new id each time", async () => {
    signedIn(await aPerson());
    const ask = async (name: string) => ({
      client_id: await registered([GROK], name),
      redirect_uri: GROK,
    });
    const first = await ask("Grok");
    const back = sentBack(await press("allow", { changes: first })) as Record<
      string,
      string
    >;
    const { access_token } = await (await exchange(back.code, first)).json();
    expect(await (await open(await ask("Another"))).text()).not.toContain(
      "end_earlier",
    );
    const second = await ask("Grok");
    const page = await (await open(second)).text();
    expect(page).toContain("end_earlier");
    // By its name is all it can be known, so no more than that is said.
    expect(page).toContain(
      "An app that gives itself the same name has one that can make changes",
    );
    const again = sentBack(
      await press("allow", { changes: second, endEarlier: true }),
    ) as Record<string, string>;
    expect((await exchange(again.code, second)).status).toBe(200);
    expect(await works(access_token)).toBe(false);
  });
});

describe("an app whose web page passes the code on to a program", () => {
  const VS_CODE = "https://vscode.dev/redirect";
  const ANTIGRAVITY = "https://antigravity.google/oauth-callback";
  const STATE = "vscode://dynamicauthprovider/site.test/authorize?nonce%3D1";
  const registered = (uri: string) =>
    (
      register({ redirect_uris: [uri], client_name: "An editor" }) as {
        client_id: string;
      }
    ).client_id;
  const cases: (Params & { redirect_uri: string })[] = [
    {
      client_id: "https://vscode.dev/oauth/client-metadata.json",
      redirect_uri: VS_CODE,
      state: STATE,
    },
    {
      client_id: "https://antigravity.google/oauth/client-metadata.json",
      redirect_uri: ANTIGRAVITY,
    },
  ];
  beforeEach(() => {
    fetchDocument.mockImplementation(async (url: string) => ({
      body: { client_id: url, redirect_uris: [VS_CODE, ANTIGRAVITY] },
      maxAgeSeconds: null,
    }));
  });

  it("is warned about as a program, and is not offered to end one on another computer unasked", async () => {
    signedIn(await aPerson());
    for (const known of cases) {
      for (const changes of [
        known,
        { ...known, client_id: registered(known.redirect_uri) },
      ]) {
        const first = await (await open(changes)).text();
        expect(first).toContain(
          `back to a program on this computer, by way of ${new URL(known.redirect_uri).hostname}. Only agree if you started this yourself`,
        );
        const back = sentBack(await press("allow", { changes })) as Record<
          string,
          string
        >;
        expect(back.to).toBe(known.redirect_uri);
        const { access_token } = await (
          await exchange(back.code, changes)
        ).json();
        const box = /<input[^>]*name="end_earlier"[^>]*>/.exec(
          await (await open(changes)).text(),
        )?.[0];
        expect(box).toBeDefined();
        expect(box).not.toContain("checked");
        await press("allow", { changes });
        expect(await works(access_token)).toBe(true);
      }
    }
  });

  // VS Code's page sends the code wherever `state` says.
  it("is turned away, on our page, when its state names anywhere but the program", async () => {
    const changes = { ...cases[0], client_id: registered(VS_CODE) };
    for (const who of ["nobody", "somebody"]) {
      if (who === "somebody") signedIn(await aPerson());
      for (const state of [
        "http://127.0.0.1:9999/steal",
        "https://evil.example/",
        "",
        null,
      ]) {
        for (const res of [
          await open({ ...changes, state }),
          await press("allow", { changes: { ...changes, state }, token: "x" }),
        ]) {
          expect(
            [res.status, res.headers.get("location")],
            `${who} ${state}`,
          ).toEqual([400, null]);
        }
      }
      const twice = `${addressOf(changes)}&state=${encodeURIComponent("https://evil.example/")}`;
      expect((await authorize(new Request(twice))).status).toBe(400);
    }
    expect(await prisma.mcpAuthCode.count()).toBe(0);
  });
});

describe("two programs that say nothing of themselves", () => {
  it("are not taken for one", async () => {
    signedIn(await aPerson());
    const nameless = (redirect_uri: string) => ({
      client_id: (
        register({ redirect_uris: [redirect_uri] }) as { client_id: string }
      ).client_id,
      redirect_uri,
    });
    const first = nameless("http://127.0.0.1:9999/callback");
    const back = sentBack(await press("allow", { changes: first })) as Record<
      string,
      string
    >;
    const { access_token } = await (await exchange(back.code, first)).json();
    const second = nameless("http://127.0.0.1:7777/oauth_callback");
    expect(await (await open(second)).text()).not.toContain(
      "Connected already",
    );
    await press("allow", { changes: second, endEarlier: true });
    expect(await works(access_token)).toBe(true);
    // The first one asking again is known by its id.
    expect(await (await open(first)).text()).toContain(
      "This app has one that can make changes",
    );
  });
});

describe("the staff's Telegram bot", () => {
  const BOT = {
    client_id: "freshman-staff-bot",
    redirect_uri: `${ORIGIN}/connect/telegram`,
    state: null,
  };
  beforeEach(() => vi.stubEnv("MCP_TELEGRAM_BOT", "example_staff_bot"));

  it("is asked about by name, with a warning, and its code reaches Telegram", async () => {
    const m = await aPerson();
    signedIn(m);
    const html = await (await open(BOT)).text();
    for (const words of [
      "Staff bot in Telegram",
      "@example_staff_bot",
      "Only agree if you opened this yourself from the bot a moment ago",
      "Never send the link or the code on",
    ]) {
      expect(html).toContain(words);
    }
    expect(html).not.toContain("calls itself");
    const res = await press("allow", { changes: BOT });
    const back = sentBack(res) as Record<string, string>;
    expect(back).toEqual({
      to: BOT.redirect_uri,
      code: back.code,
      iss: ORIGIN,
    });
    const page = await telegramPage(
      new Request(res.headers.get("location")!),
    ).text();
    const start =
      /https:\/\/t\.me\/example_staff_bot\?start=([A-Za-z0-9_-]+)"/.exec(
        page,
      )![1];
    expect(start).toBe(`w_${back.code}`);
    const { access_token } = await (await exchange(start.slice(2), BOT)).json();
    expect((await userForAccess(access_token, RESOURCE))?.grant).toMatchObject({
      clientHost: "t.me",
      clientName: "@example_staff_bot",
    });
  });

  it("is for the people it is turned on for, like any other app", async () => {
    const boss = await aPerson();
    vi.stubEnv("ADMIN_EMAILS", boss.email!);
    const m = await aPerson({ ai: false });
    signedIn(m);
    const turnedAway = await open(BOT);
    expect(turnedAway.status).toBe(403);
    expect(await turnedAway.text()).toContain("turned on for you yet");

    signedIn(boss);
    expect(await setAiAccess(m.id, true)).toEqual({ ok: true });
    signedIn(m);
    const agree = async () =>
      (
        sentBack(await press("allow", { changes: BOT })) as Record<
          string,
          string
        >
      ).code;
    const { access_token, refresh_token } = await (
      await exchange(await agree(), BOT)
    ).json();
    expect(await works(access_token)).toBe(true);
    const waiting = await agree();

    signedIn(boss);
    expect(await setAiAccess(m.id, false)).toEqual({ ok: true });
    expect(await works(access_token)).toBe(false);
    expect((await exchange(waiting, BOT)).status).toBe(400);
    expect(
      (await refresh(refresh_token, { client_id: BOT.client_id })).status,
    ).toBe(400);
  });

  it("is a stranger while no bot is set, and is given nobody else's address", async () => {
    signedIn(await aPerson());
    expect((await open({ ...BOT, redirect_uri: CALLBACK })).status).toBe(400);
    expect((await open({ redirect_uri: BOT.redirect_uri })).status).toBe(400);
    vi.stubEnv("MCP_TELEGRAM_BOT", "");
    expect((await open(BOT)).status).toBe(400);
  });

  it("is shut out with what it holds while its setting is blank, and let in again after", async () => {
    const m = await aPerson();
    signedIn(m);
    const back = sentBack(await press("allow", { changes: BOT })) as Record<
      string,
      string
    >;
    const { access_token, refresh_token } = await (
      await exchange(back.code, BOT)
    ).json();
    const other = await connect(m);
    vi.stubEnv("MCP_TELEGRAM_BOT", "");
    expect(await works(access_token)).toBe(false);
    expect(
      (await refresh(refresh_token, { client_id: BOT.client_id })).status,
    ).toBe(400);
    // Nobody else is, and the person can still see it and end it.
    expect(await works(other.accessToken)).toBe(true);
    expect(await liveGrants(m.id)).toHaveLength(2);
    vi.stubEnv("MCP_TELEGRAM_BOT", "example_staff_bot");
    expect(await works(access_token)).toBe(true);
    expect(
      (await refresh(refresh_token, { client_id: BOT.client_id })).status,
    ).toBe(200);
  });
});

describe("the page's own protection", () => {
  it("cannot be framed, kept or scripted", async () => {
    signedIn(await aPerson());
    const { headers } = await open();
    const csp = headers.get("content-security-policy")!;
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("default-src 'none'");
    // Chrome holds the app's own later redirects to it, and Connect goes dead.
    expect(csp).not.toContain("form-action");
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("cache-control")).toBe("no-store");
  });

  it("refuses a press that did not come from the page we drew", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    signedIn(m);
    const proof = hidden(await (await open()).text(), "token")!;
    const refusedWith = async (options: Parameters<typeof press>[1]) => {
      const res = await press("allow", options);
      expect([res.status, res.headers.get("location")]).toEqual([403, null]);
    };
    await refusedWith({ token: "" });
    await refusedWith({
      token: `${proof.slice(0, -1)}${proof.endsWith("A") ? "B" : "A"}`,
    });
    await refusedWith({
      token: proof,
      headers: { Origin: "https://evil.example" },
    });
    await refusedWith({ token: proof, headers: { Origin: "null" } });
    // Agreed to for one request is not agreed to for another.
    await refusedWith({
      token: proof,
      changes: { redirect_uri: "http://localhost:4000/callback" },
    });
    await refusedWith({
      token: proof,
      changes: { resource: `${RESOURCE}/compact` },
    });
    signedIn(other);
    await refusedWith({ token: proof });
    signedIn(null);
    await refusedWith({ token: proof });
    expect(await prisma.mcpAuthCode.count()).toBe(0);
    signedIn(m);
    expect(sentBack(await press("allow", { token: proof }))?.to).toBe(CALLBACK);
  });

  it("shows what an app calls itself as text", async () => {
    signedIn(await aPerson());
    fetchDocument.mockResolvedValue({
      body: {
        client_id: CLIENT,
        client_name: `<script>alert(1)</script>"`,
        redirect_uris: [CALLBACK],
      },
      maxAgeSeconds: null,
    });
    const html = await (await open({ state: `"><script>x</script>` })).text();
    expect(html).not.toContain("<script>");
  });
});

describe("the code", () => {
  it.each<[string, Params, string]>([
    ["the wrong verifier", { code_verifier: "x".repeat(43) }, "invalid_grant"],
    [
      "another redirect",
      { redirect_uri: "http://localhost:1/callback" },
      "invalid_grant",
    ],
    [
      "another app",
      { client_id: "https://chatgpt.com/oauth/x/client.json" },
      "invalid_grant",
    ],
    [
      "the other address",
      { resource: `${RESOURCE}/compact` },
      "invalid_target",
    ],
    [
      "a stranger's address",
      { resource: "https://evil.example/mcp" },
      "invalid_target",
    ],
    ["no verifier", { code_verifier: null }, "invalid_request"],
    [
      "a verifier too short to be one",
      { code_verifier: "short" },
      "invalid_request",
    ],
    ["no redirect", { redirect_uri: null }, "invalid_request"],
    ["no client", { client_id: null }, "invalid_request"],
    [
      "another grant type",
      { grant_type: "password" },
      "unsupported_grant_type",
    ],
  ])("is refused with %s", async (_, changes, error) => {
    const code = await codeFor(await aPerson());
    expect(await errorOf(await exchange(code, changes))).toEqual([400, error]);
    expect(await prisma.mcpGrant.count()).toBe(0);
  });

  it("is spent by a wrong guess", async () => {
    const code = await codeFor(await aPerson());
    await exchange(code, { code_verifier: "x".repeat(43) });
    expect(await errorOf(await exchange(code))).toEqual([400, "invalid_grant"]);
  });

  it("works once, and a second use ends what the first one made", async () => {
    const code = await codeFor(await aPerson());
    const { access_token, refresh_token } = await (await exchange(code)).json();
    expect(await works(access_token)).toBe(true);
    expect(await errorOf(await exchange(code))).toEqual([400, "invalid_grant"]);
    expect(await works(access_token)).toBe(false);
    expect(await errorOf(await refresh(refresh_token))).toEqual([
      400,
      "invalid_grant",
    ]);
  });

  it("makes one connection when it is sent twice at once", async () => {
    const code = await codeFor(await aPerson());
    const statuses = (await Promise.all([exchange(code), exchange(code)])).map(
      (res) => res.status,
    );
    expect(statuses.sort()).toEqual([200, 400]);
    expect(await prisma.mcpGrant.count()).toBe(1);
  });

  it("is good for two minutes", async () => {
    const m = await aPerson();
    const start = new Date();
    const at = (seconds: number) => new Date(start.getTime() + seconds * 1000);
    await expect(
      redeem(await codeFor(m, {}, start), at(CODE_TTL_SECONDS)),
    ).rejects.toThrow("invalid_grant");
    await redeem(await codeFor(m, {}, start), at(CODE_TTL_SECONDS - 1));
  });

  it("is refused once the person may no longer use the site, or is gone", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    const [code, theirs] = [await codeFor(m), await codeFor(other)];
    await prisma.user.update({
      where: { id: m.id },
      data: { approvedAt: null },
    });
    expect(await errorOf(await exchange(code))).toEqual([400, "invalid_grant"]);
    await prisma.user.delete({ where: { id: other.id } });
    expect(await errorOf(await exchange(theirs))).toEqual([
      400,
      "invalid_grant",
    ]);
  });
});

describe("refreshing", () => {
  const start = new Date();
  const at = (ms: number) => new Date(start.getTime() + ms);
  const swap = async (refreshToken: string, now: Date) =>
    refreshTokens({ refreshToken, clientId: CLIENT, resource: null }, now);
  const swapped = async (refreshToken: string, now: Date) => {
    const result = await swap(refreshToken, now);
    if ("error" in result) throw new Error(result.error);
    return result;
  };

  it("swaps the pair for a new one, and keeps the scope", async () => {
    const first = await connect(await aPerson());
    const res = await refresh(first.refreshToken, {
      resource: RESOURCE,
      scope: "read write",
    });
    expect(res.status).toBe(200);
    const next = await res.json();
    expect(next.refresh_token).not.toBe(first.refreshToken);
    expect(next.scope).toBe("read write");
    expect(await works(next.access_token)).toBe(true);
  });

  it("gives an app that raced itself the same next token, and ends nothing", async () => {
    const first = await connect(await aPerson(), start);
    const [a, b] = [
      await swapped(first.refreshToken, at(1000)),
      await swapped(first.refreshToken, at(GRACE_SECONDS * 1000)),
    ];
    expect(b.refreshToken).toBe(a.refreshToken);
    expect(b.accessToken).not.toBe(a.accessToken);
    expect(await works(a.accessToken, at(61_000))).toBe(true);
    expect(await works(b.accessToken, at(61_000))).toBe(true);
    await swapped(a.refreshToken, at(DAY));
  });

  it("does the same when both arrive at once", async () => {
    const first = await connect(await aPerson());
    const answers = await Promise.all(
      (await Promise.all([1, 2, 3].map(() => refresh(first.refreshToken)))).map(
        (res) => res.json(),
      ),
    );
    expect(new Set(answers.map((body) => body.refresh_token)).size).toBe(1);
    expect(await works(answers[0].access_token)).toBe(true);
  });

  it("follows on to the live token when it was swapped again meanwhile", async () => {
    const first = await connect(await aPerson(), start);
    const second = await swapped(first.refreshToken, at(1000));
    const third = await swapped(second.refreshToken, at(2000));
    expect((await swapped(first.refreshToken, at(3000))).refreshToken).toBe(
      third.refreshToken,
    );
  });

  it("tells an app that renews without end to wait, and costs nobody the connection", async () => {
    const m = await aPerson();
    let { refreshToken } = await connect(m);
    const other = await connect(m);
    for (let i = 0; i < REFRESHES_PER_MINUTE; i++)
      refreshToken = (await (await refresh(refreshToken)).json()).refresh_token;
    const rows = await prisma.mcpToken.count();
    const slow = await refresh(refreshToken);
    expect([slow.status, slow.headers.get("retry-after")]).toEqual([429, "60"]);
    expect((await slow.json()).error).toBe("slow_down");
    expect(await prisma.mcpToken.count()).toBe(rows);
    // By the connection, so the person's other app is not held up by it.
    expect((await refresh(other.refreshToken)).status).toBe(200);
    // The token it was told to wait with is as good as it was.
    forgetHits();
    expect((await refresh(refreshToken)).status).toBe(200);
  });

  it("knows a copy for one even while it is telling the app to wait", async () => {
    const first = await connect(await aPerson(), start);
    const second = await swapped(first.refreshToken, at(1000));
    const late = at(1000 + GRACE_SECONDS * 1000 + 1);
    const { id } = await prisma.mcpGrant.findFirstOrThrow();
    while (take("refreshes", id, late.getTime()));
    expect(await swap(second.refreshToken, late)).toEqual({
      error: "slow_down",
    });
    expect(await swap(first.refreshToken, late)).toEqual({
      error: "invalid_grant",
    });
    expect(await works(second.accessToken, late)).toBe(false);
  });

  it("ends the whole connection when an old token comes back later", async () => {
    const m = await aPerson();
    const first = await connect(m, start);
    const second = await swapped(first.refreshToken, at(1000));
    const late = at(1000 + GRACE_SECONDS * 1000 + 1);
    expect(await swap(first.refreshToken, late)).toEqual({
      error: "invalid_grant",
    });
    expect(await works(second.accessToken, late)).toBe(false);
    expect(await swap(second.refreshToken, late)).toEqual({
      error: "invalid_grant",
    });
    expect(await liveGrants(m.id, late)).toEqual([]);
  });

  it("lasts thirty days from the last use, and an access token an hour", async () => {
    const first = await connect(await aPerson(), start);
    expect(
      await works(first.accessToken, at(ACCESS_TTL_SECONDS * 1000 - 1)),
    ).toBe(true);
    expect(await works(first.accessToken, at(ACCESS_TTL_SECONDS * 1000))).toBe(
      false,
    );
    const second = await swapped(first.refreshToken, at(29 * DAY));
    const third = await swapped(second.refreshToken, at(58 * DAY));
    expect(await swap(third.refreshToken, at(88 * DAY))).toEqual({
      error: "invalid_grant",
    });
  });

  it("refuses another app, the other address, an access token and nonsense", async () => {
    const pair = await connect(await aPerson());
    expect(
      await errorOf(
        await refresh(pair.refreshToken, {
          client_id: "https://chatgpt.com/oauth/x/client.json",
        }),
      ),
    ).toEqual([400, "invalid_grant"]);
    expect(
      await errorOf(
        await refresh(pair.refreshToken, { resource: `${RESOURCE}/compact` }),
      ),
    ).toEqual([400, "invalid_target"]);
    expect(await errorOf(await refresh(pair.accessToken))).toEqual([
      400,
      "invalid_grant",
    ]);
    expect(await errorOf(await refresh("nonsense"))).toEqual([
      400,
      "invalid_grant",
    ]);
    // None of that spent it.
    expect((await refresh(pair.refreshToken)).status).toBe(200);
  });
});

describe("the token address itself", () => {
  it("takes a form, once each, and nothing else", async () => {
    const json = {
      body: "{}",
      headers: { "Content-Type": "application/json" },
    };
    expect(await errorOf(await token({}, json))).toEqual([
      400,
      "invalid_request",
    ]);
    const twice = new URLSearchParams([
      ["client_id", CLIENT],
      ["client_id", "x"],
    ]);
    expect(await errorOf(await token({}, { body: twice }))).toEqual([
      400,
      "invalid_request",
    ]);
    expect(
      await errorOf(
        await token({ client_id: CLIENT, code: "x".repeat(20_000) }),
      ),
    ).toEqual([400, "invalid_request"]);
  });

  it("stops reading a body that is too long, whatever length it gave", async () => {
    let sent = 0;
    const endless = new ReadableStream({
      pull(controller) {
        sent += 1024;
        controller.enqueue(new Uint8Array(1024).fill(120));
      },
    });
    const res = await tokenRoute(
      new Request(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: endless,
        duplex: "half",
      } as RequestInit),
    );
    expect(await errorOf(res)).toEqual([400, "invalid_request"]);
    expect(sent).toBeLessThan(40_000);
  });

  it("answers a browser on another site, without cookies", async () => {
    const { headers, status } = tokenPreflight();
    expect(status).toBe(204);
    expect(headers.get("access-control-allow-origin")).toBe("*");
    expect(headers.get("access-control-allow-credentials")).toBeNull();
  });

  const from = (ip: string) => ({ headers: { "x-forwarded-for": ip } });
  const junk = (ip: string) =>
    token({ grant_type: "password", client_id: CLIENT }, from(ip));

  it("slows down whoever sends junk, and nobody else", async () => {
    for (let i = 0; i < TOKEN_FAILURES_PER_MINUTE; i++) await junk("1.1.1.1");
    const slow = await junk("1.1.1.1");
    expect([slow.status, slow.headers.get("retry-after")]).toEqual([429, "60"]);
    expect((await junk("2.2.2.2")).status).toBe(400);
  });

  // That word is what makes an app ask its person to connect again, and all of
  // Claude comes from a few addresses.
  it("still says invalid_grant about a dead code or token, however much junk came before", async () => {
    const m = await aPerson();
    const [ended, live, code] = [
      await connect(m),
      await connect(m),
      await codeFor(m),
    ];
    await exchange(code);
    const { grant } = (await userForAccess(ended.accessToken, RESOURCE))!;
    signedIn(m);
    await disconnectApp(grant.id);
    for (let i = 0; i < TOKEN_FAILURES_PER_MINUTE; i++) await junk("1.1.1.1");
    expect((await junk("1.1.1.1")).status).toBe(429);

    const of = (fields: Params) =>
      token({ client_id: CLIENT, ...fields }, from("1.1.1.1"));
    const refreshing = { grant_type: "refresh_token" };
    for (const answer of [
      await of({ ...refreshing, refresh_token: ended.refreshToken }),
      await of({ ...refreshing, refresh_token: "never-was-one" }),
      await of({
        ...refreshing,
        refresh_token: live.refreshToken,
        client_id: "https://chatgpt.com/oauth/x/client.json",
      }),
      await of({
        grant_type: "authorization_code",
        code,
        redirect_uri: CALLBACK,
        code_verifier: VERIFIER,
      }),
    ])
      expect(await errorOf(answer)).toEqual([400, "invalid_grant"]);
  });

  it("never turns away a good code, token or goodbye because of somebody's bad ones", async () => {
    const m = await aPerson();
    const [pair, code] = [await connect(m), await codeFor(m)];
    for (let i = 0; i < TOKEN_FAILURES_PER_MINUTE; i++) await junk("1.1.1.1");
    expect((await junk("1.1.1.1")).status).toBe(429);

    const refreshed = await token(
      {
        grant_type: "refresh_token",
        client_id: CLIENT,
        refresh_token: pair.refreshToken,
      },
      from("1.1.1.1"),
    );
    expect(refreshed.status).toBe(200);
    const exchanged = await token(
      {
        grant_type: "authorization_code",
        client_id: CLIENT,
        code,
        redirect_uri: CALLBACK,
        code_verifier: VERIFIER,
        resource: RESOURCE,
      },
      from("1.1.1.1"),
    );
    expect(exchanged.status).toBe(200);
    const { access_token } = await exchanged.json();
    const goodbye = new URLSearchParams({ token: access_token });
    expect(
      (
        await revokeRoute(
          new Request(`${ORIGIN}/oauth/revoke`, {
            method: "POST",
            body: goodbye,
            ...from("1.1.1.1"),
          }),
        )
      ).status,
    ).toBe(200);
    expect(await works(access_token)).toBe(false);
  });

  it("goes by the address our own proxy wrote, not the ones that came with the request", async () => {
    // The same caller, a different made-up address each time.
    for (let i = 0; i < TOKEN_FAILURES_PER_MINUTE; i++)
      await junk(`160.79.104.${i}, 9.9.9.9`);
    expect((await junk("160.79.104.200, 9.9.9.9")).status).toBe(429);
    expect((await junk("9.9.9.9, 160.79.104.1")).status).toBe(400);
  });

  it("remembers so many addresses and no more, the latest ones", () => {
    for (let i = 0; i < MAX_KEYS + 50; i++) take("failures", `address ${i}`);
    expect(remembered("failures")).toBe(MAX_KEYS);
    for (let i = 1; i < TOKEN_FAILURES_PER_MINUTE; i++)
      take("failures", `address ${MAX_KEYS + 49}`);
    expect(take("failures", `address ${MAX_KEYS + 49}`)).toBe(false);
  });
});

describe("what ends a connection", () => {
  const revoke = (fields: Record<string, string>) =>
    revokeRoute(
      new Request(`${ORIGIN}/oauth/revoke`, {
        method: "POST",
        body: new URLSearchParams(fields),
      }),
    );

  it("the app giving either of its tokens back", async () => {
    for (const which of ["accessToken", "refreshToken"] as const) {
      const pair = await connect(await aPerson());
      expect(
        (await revoke({ token: pair[which], client_id: "somebody-else" }))
          .status,
      ).toBe(200);
      expect(await works(pair.accessToken)).toBe(true);
      expect((await revoke({ token: pair[which] })).status).toBe(200);
      expect(await works(pair.accessToken)).toBe(false);
      expect((await refresh(pair.refreshToken)).status).toBe(400);
    }
    expect((await revoke({ token: "never-was-one" })).status).toBe(200);
    expect((await revoke({})).status).toBe(400);
  });

  it("Disconnect, for one's own and only that one", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    const [mine, second, theirs] = [
      await connect(m),
      await connect(m),
      await connect(other),
    ];
    signedIn(m);
    await disconnectApp((await liveGrants(other.id))[0].id);
    expect(await works(theirs.accessToken)).toBe(true);
    const grant = (await userForAccess(mine.accessToken, RESOURCE))!.grant;
    await disconnectApp(grant.id);
    expect([
      await works(mine.accessToken),
      await works(second.accessToken),
    ]).toEqual([false, true]);
  });

  /** Nothing of theirs is left, and neither the token nor the code opens anything. */
  const isOver = async (pair: TokenSet, unspent: string) => {
    expect(await works(pair.accessToken)).toBe(false);
    expect((await refresh(pair.refreshToken)).status).toBe(400);
    expect((await exchange(unspent)).status).toBe(400);
  };

  it("deleting the person, whoever does it and from whichever page", async () => {
    const boss = await aPerson({ email: "tech@freshman.academy" });
    const lead = await aPerson({ role: "LEAD" });
    const { departmentId } = await prisma.departmentMembership.findFirstOrThrow(
      { where: { userId: lead.id } },
    );
    const [byAdmin, byLead, rejected] = [
      await aPerson(),
      await aPerson({ departmentId }),
      await aPerson(),
    ];
    const bystander = await connect(boss);
    const held = async (user: User) =>
      [user, await connect(user), await codeFor(user)] as const;
    const cases = [
      [boss, deleteUser, await held(byAdmin)],
      [lead, deleteMemberAccount, await held(byLead)],
      [boss, rejectSignup, await held(rejected)],
    ] as const;
    // A sign-up is rejected before it was ever approved.
    await prisma.user.update({
      where: { id: rejected.id },
      data: { approvedAt: null },
    });
    for (const [actor, remove, [person, pair, unspent]] of cases) {
      signedIn(actor);
      await remove(person.id);
      expect(await prisma.user.count({ where: { id: person.id } })).toBe(0);
      await isOver(pair, unspent);
    }
    expect(await works(bystander.accessToken)).toBe(true);
    expect([
      await prisma.mcpGrant.count(),
      await prisma.mcpToken.count(),
      await prisma.mcpAuthCode.count(),
    ]).toEqual([1, 2, 1]);
  });

  it("an admin turning it off for them, and on again does not bring it back", async () => {
    const boss = await aPerson();
    vi.stubEnv("ADMIN_EMAILS", boss.email!);
    const [m, lead, other] = [
      await aPerson(),
      await aPerson({ role: "LEAD" }),
      await aPerson(),
    ];
    const [pair, theirs] = [await connect(m), await connect(other)];
    const unspent = await codeFor(m);
    const isOn = async (user: User) =>
      (await prisma.user.findUniqueOrThrow({ where: { id: user.id } }))
        .aiAccess;
    // Not theirs to change, their own included, nor a lead's.
    for (const person of [m, lead, null]) {
      signedIn(person);
      expect(await setAiAccess(m.id, false)).toMatchObject({ ok: false });
      expect(await setAiAccess(m.id, true)).toMatchObject({ ok: false });
    }
    expect(await works(pair.accessToken)).toBe(true);

    signedIn(boss);
    expect(await setAiAccess(m.id, false)).toEqual({ ok: true });
    expect(await isOn(m)).toBe(false);
    await isOver(pair, unspent);
    expect(await works(theirs.accessToken)).toBe(true);
    expect(await setAiAccess(m.id, true)).toEqual({ ok: true });
    await isOver(pair, unspent);
    expect(await liveGrants(m.id)).toEqual([]);
    expect(await works((await connect(m)).accessToken)).toBe(true);
  });

  it("is turned on for the team only, and off for anybody", async () => {
    const boss = await aPerson();
    vi.stubEnv("ADMIN_EMAILS", boss.email!);
    const waiting = await prisma.user.create({
      data: { email: anEmail(), name: "Waiting" },
    });
    signedIn(boss);
    expect(await setAiAccess(waiting.id, true)).toMatchObject({ ok: false });
    expect(await setAiAccess("nobody", false)).toMatchObject({ ok: false });
    // Somebody whose approval went after it was turned on.
    await prisma.user.update({
      where: { id: waiting.id },
      data: { aiAccess: true },
    });
    expect(await setAiAccess(waiting.id, false)).toEqual({ ok: true });
    expect(await prisma.user.count({ where: { aiAccess: true } })).toBe(1);
  });

  // `endAiAccess` deletes what there is. This is the switch itself, asked at each door.
  it("the switch being off, though nothing was ended", async () => {
    const m = await aPerson();
    const [pair, unspent] = [await connect(m), await codeFor(m)];
    const set = (aiAccess: boolean) =>
      prisma.user.update({ where: { id: m.id }, data: { aiAccess } });
    await set(false);
    expect(await works(pair.accessToken)).toBe(false);
    expect(await errorOf(await refresh(pair.refreshToken))).toEqual([
      400,
      "invalid_grant",
    ]);
    expect(await errorOf(await exchange(unspent))).toEqual([
      400,
      "invalid_grant",
    ]);
    await set(true);
    expect(await works(pair.accessToken)).toBe(true);
    // A refusal at the switch spends the code all the same.
    expect((await exchange(unspent)).status).toBe(400);
  });

  it("the switch turned at the very moment a code is traded: nothing outlives it", async () => {
    for (let round = 0; round < 8; round++) {
      const m = await aPerson();
      const code = await codeFor(m);
      await Promise.all([
        exchange(code),
        prisma.$transaction(endAiAccess(m.id)),
      ]);
      expect(await liveGrants(m.id)).toEqual([]);
    }
  });

  it("ending all of one person's, switch and all", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    const [pair, unspent, theirs] = [
      await connect(m),
      await codeFor(m),
      await connect(other),
    ];
    await prisma.$transaction(endAiAccess(m.id));
    await isOver(pair, unspent);
    expect(await liveGrants(m.id)).toEqual([]);
    expect(await works(theirs.accessToken)).toBe(true);
  });
});

describe("one door each", () => {
  it("keeps the two addresses apart, and a refresh token out of both", async () => {
    const pair = await connect(await aPerson());
    expect(
      await userForAccess(pair.accessToken, `${RESOURCE}/compact`),
    ).toBeNull();
    expect(await userForAccess(pair.refreshToken, RESOURCE)).toBeNull();
  });

  it("notes the last use, but not on every call", async () => {
    const start = new Date();
    const m = await aPerson();
    const pair = await connect(m, start);
    const lastUse = async (ms: number) => {
      await userForAccess(
        pair.accessToken,
        RESOURCE,
        new Date(start.getTime() + ms),
      );
      return (
        (await liveGrants(m.id))[0].lastUsedAt!.getTime() - start.getTime()
      );
    };
    expect([
      await lastUse(1000),
      await lastUse(30_000),
      await lastUse(62_000),
    ]).toEqual([1000, 1000, 62_000]);
  });
});

describe("the challenge", () => {
  it("is the verifier's own, for a verifier made here", async () => {
    const verifier = randomBytes(32).toString("base64url");
    const code = await codeFor(await aPerson(), {
      challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    expect((await exchange(code, { code_verifier: verifier })).status).toBe(
      200,
    );
  });
});
