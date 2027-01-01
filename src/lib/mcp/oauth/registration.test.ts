import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  OPTIONS as preflight,
  POST as registerRoute,
} from "@/app/oauth/register/route";
import { forgetHits, TOKEN_FAILURES_PER_MINUTE } from "@/lib/mcp/limits";
import {
  clientFrom,
  refusedClient,
  REGISTERED_LONG_AGO,
  sameApp,
  UNKNOWN_APP,
  WRONG_RETURN,
} from "@/lib/mcp/oauth/clients";
import {
  readRegistration,
  register,
  REGISTRATION_DAYS,
} from "@/lib/mcp/oauth/registration";

const ORIGIN = "https://week.test";
const GROK = "https://grok.com/connectors-oauth-exchange-code/";
const LOCAL = "http://127.0.0.1:33389/mcp-oauth-callback";
const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  vi.stubEnv("MCP_ENABLED", "1");
  vi.stubEnv("AUTH_URL", ORIGIN);
  vi.stubEnv("AUTH_SECRET", "a secret for the tests");
  vi.stubEnv("MCP_STATIC_CLIENT_ID", "");
  vi.stubEnv("MCP_CLIENT_HOSTS", "");
  vi.stubEnv("MCP_TELEGRAM_BOT", "example_staff_bot");
  forgetHits();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

const send = (body: unknown, headers: Record<string, string> = {}) =>
  registerRoute(
    new Request(`${ORIGIN}/oauth/register`, {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...headers },
    }),
  );
const errorOf = async (res: Response) => [res.status, (await res.json()).error];
const idFor = (
  redirect_uris: string[],
  now?: number,
  client_name?: string,
): string => {
  const made = register({ redirect_uris, client_name }, now);
  if ("error" in made) throw new Error(String(made.description));
  return made.client_id as string;
};

describe("registering", () => {
  it("answers as the RFC says, with what was registered", async () => {
    const before = Math.floor(Date.now() / 1000);
    const res = await send({
      client_name: "  Some\r\n app\u202e ",
      redirect_uris: [GROK, LOCAL, GROK],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      // Not used here, and passed over.
      scope: "read everything",
      client_uri: "https://evil.example",
      logo_uri: "https://evil.example/logo.png",
      software_statement: "x.y.z",
      made_up: { a: 1 },
    });
    expect([
      res.status,
      res.headers.get("cache-control"),
      res.headers.get("pragma"),
      res.headers.get("access-control-allow-origin"),
    ]).toEqual([201, "no-store", "no-cache", "*"]);
    const { client_id, client_id_issued_at, ...rest } = await res.json();
    expect(rest).toEqual({
      client_name: "Some app",
      redirect_uris: [GROK, LOCAL],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
    expect(client_id_issued_at).toBeGreaterThanOrEqual(before);
    expect(readRegistration(client_id)).toEqual({
      issuedAt: client_id_issued_at * 1000,
      name: "Some app",
      redirectUris: [GROK, LOCAL],
    });
  });

  it("needs only redirect_uris, and says that there is no secret", async () => {
    const body = await (await send({ redirect_uris: [LOCAL] })).json();
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(body).not.toHaveProperty("client_secret");
    expect(body).not.toHaveProperty("client_name");
  });

  it.each<[string, unknown]>([
    ["a stranger's address", ["https://evil.example/callback"]],
    [
      "a stranger's beside a listed one",
      [GROK, "https://evil.example/callback"],
    ],
    [
      "a stranger's beside a program's",
      ["https://evil.example/callback", LOCAL],
    ],
    ["the staff bot's page", [`${ORIGIN}/connect/telegram`]],
    [
      "the staff bot's page beside a listed one",
      [GROK, `${ORIGIN}/connect/telegram`],
    ],
    ["an address of our own", [`${ORIGIN}/callback`]],
    ["an app's own scheme", ["cursor://anysphere.cursor-mcp/oauth/callback"]],
    ["a script", ["javascript:alert(1)"]],
    ["a listed one with a query", [`${GROK}?next=https://evil.example`]],
    ["none", []],
    ["nothing", undefined],
    ["words", GROK],
    ["numbers", [1]],
    ["a list in a list", [[GROK]]],
    ["too many", Array.from({ length: 11 }, (_, n) => `http://127.0.0.1/${n}`)],
    ["one too long", [`http://127.0.0.1/${"x".repeat(300)}`]],
  ])("is refused with %s", async (_, redirect_uris) => {
    expect(await errorOf(await send({ redirect_uris }))).toEqual([
      400,
      "invalid_redirect_uri",
    ]);
  });

  // With the site itself on this computer, its page is at a loopback address.
  it("is refused the staff bot's page on a developer's machine too, by any of its names", async () => {
    vi.stubEnv("AUTH_URL", "http://localhost:3000");
    for (const uri of [
      "http://localhost:3000/connect/telegram",
      "http://127.0.0.1:3000/connect/telegram",
      "http://localhost:1/connect/telegram",
      "http://localhost:3000/connect/telegram/",
    ]) {
      expect(await errorOf(await send({ redirect_uris: [uri] })), uri).toEqual([
        400,
        "invalid_redirect_uri",
      ]);
    }
  });

  it.each<[string, Record<string, unknown>]>([
    [
      "a secret in the form",
      { token_endpoint_auth_method: "client_secret_post" },
    ],
    [
      "a secret in the header",
      { token_endpoint_auth_method: "client_secret_basic" },
    ],
    ["a method that is not a word", { token_endpoint_auth_method: null }],
    ["only another grant type", { grant_types: ["client_credentials"] }],
    ["grant types that are no list", { grant_types: "authorization_code" }],
    ["the implicit flow", { response_types: ["token"] }],
    ["a name that is not text", { client_name: { a: 1 } }],
    [
      "more than an id can hold",
      {
        redirect_uris: Array.from(
          { length: 10 },
          (_, n) => `http://127.0.0.1/${n}${"x".repeat(200)}`,
        ),
      },
    ],
  ])("is refused with %s", async (_, changes) => {
    expect(
      await errorOf(await send({ redirect_uris: [LOCAL], ...changes })),
    ).toEqual([400, "invalid_client_metadata"]);
  });

  it("takes one JSON object of a sensible size, and nothing else", async () => {
    const bad = [400, "invalid_client_metadata"];
    for (const body of ["", "{", "null", "[]", "1", '"x"', "[{}]"])
      expect(await errorOf(await send(body)), body).toEqual(bad);
    expect(
      await errorOf(
        await send({ redirect_uris: [LOCAL], pad: "x".repeat(20_000) }),
      ),
    ).toEqual(bad);
    expect(
      await errorOf(
        await send("redirect_uris=x", {
          "Content-Type": "application/x-www-form-urlencoded",
        }),
      ),
    ).toEqual(bad);
    // No length to go by, so it has to be counted on the way in.
    let sent = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (++sent > 1000) return controller.close();
        controller.enqueue(new Uint8Array(4096).fill(32));
      },
    });
    const endless = new Request(`${ORIGIN}/oauth/register`, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json" },
      duplex: "half",
    } as RequestInit);
    expect(await errorOf(await registerRoute(endless))).toEqual(bad);
    expect(sent).toBeLessThan(20);
  });

  it("may be asked by a page on another site, without cookies", () => {
    const { status, headers } = preflight();
    expect([
      status,
      headers.get("access-control-allow-origin"),
      headers.get("access-control-allow-credentials"),
    ]).toEqual([204, "*", null]);
    expect(headers.get("access-control-allow-headers")).toContain(
      "Content-Type",
    );
  });
});

describe("how often", () => {
  const from = (ip: string) => ({ "X-Forwarded-For": ip });
  const good = async (headers: Record<string, string> = {}) =>
    (await send({ redirect_uris: [LOCAL] }, headers)).status;

  // The address may be one a stranger made up, or one that a whole office or an app's servers share.
  it("lets nobody keep an address from registering, by good ones or bad", async () => {
    for (const address of [
      "203.0.113.7",
      "198.51.100.9, 172.70.1.1",
      "127.0.0.1",
      "",
    ]) {
      const headers = address ? from(address) : {};
      for (let n = 0; n < 200; n++)
        expect(await good(headers), address).toBe(201);
      for (let n = 0; n <= TOKEN_FAILURES_PER_MINUTE; n++)
        await send("{", headers);
      expect(await good(headers), address).toBe(201);
    }
  });

  it("slows down a loop of bad ones", async () => {
    for (let n = 0; n < TOKEN_FAILURES_PER_MINUTE; n++)
      expect((await send("{", from("3.3.3.3"))).status).toBe(400);
    const slow = await send("{", from("3.3.3.3"));
    expect([slow.status, slow.headers.get("retry-after")]).toEqual([429, "60"]);
    expect((await send("{", from("4.4.4.4"))).status).toBe(400);
  });
});

describe("the id", () => {
  it("opens what it was registered for, and shows who is really asking", async () => {
    const id = idFor([GROK, LOCAL], undefined, "Claude");
    expect(await clientFrom(id, GROK, "somebody")).toEqual({
      id,
      host: "grok.com",
      name: "Claude",
      registered: true,
    });
    expect(
      await clientFrom(id, "http://127.0.0.1:9/mcp-oauth-callback", "somebody"),
    ).toMatchObject({ host: "127.0.0.1" });
  });

  it("opens nothing else: another listed address, another path, another name for the computer, the bot's page", () => {
    const id = idFor([GROK, LOCAL]);
    for (const uri of [
      "https://claude.ai/api/mcp/auth_callback",
      "http://127.0.0.1:33389/callback",
      "http://localhost:33389/mcp-oauth-callback",
      "http://[::1]:33389/mcp-oauth-callback",
      `${LOCAL}?x=1`,
      `${GROK}#x`,
      `${ORIGIN}/connect/telegram`,
      "https://evil.example/callback",
      "",
    ])
      expect(refusedClient(id, uri), uri).toBe(WRONG_RETURN);
  });

  it("is refused when it was changed anywhere, cut short, made longer or put together from two", () => {
    const [id, other] = [idFor([LOCAL]), idFor([GROK])];
    expect(refusedClient(id, LOCAL)).toBeNull();
    const [, record, seal] = id.split(".");
    for (let at = 0; at < id.length; at++) {
      const changed = `${id.slice(0, at)}${id[at] === "A" ? "B" : "A"}${id.slice(at + 1)}`;
      expect(refusedClient(changed, LOCAL), String(at)).toBe(UNKNOWN_APP);
    }
    const forged = Buffer.from(
      JSON.stringify([
        Math.floor(Date.now() / 1000),
        "x",
        ["https://evil.example/callback"],
      ]),
    ).toString("base64url");
    for (const bad of [
      ...Array.from({ length: id.length }, (_, length) => id.slice(0, length)),
      `${id}A`,
      `${id}=`,
      `${id}\n`,
      ` ${id}`,
      `reg1.${other.split(".")[1]}.${seal}`,
      `reg1.${forged}.${seal}`,
      `reg1.${forged}.`,
      `reg1.${forged}`,
      `reg2.${record}.${seal}`,
      `reg1..${seal}`,
      `reg1.${"A".repeat(100_000)}.${seal}`,
      `REG1.${record}.${seal}`,
    ]) {
      expect(refusedClient(bad, LOCAL), bad.slice(0, 80)).toBe(UNKNOWN_APP);
      expect(refusedClient(bad, "https://evil.example/callback")).toBe(
        UNKNOWN_APP,
      );
    }
  });

  it("is a stranger's under another secret, and at another copy of the site", () => {
    const id = idFor([LOCAL]);
    vi.stubEnv("AUTH_URL", "https://log.test");
    expect(refusedClient(id, LOCAL)).toBe(UNKNOWN_APP);
    vi.stubEnv("AUTH_URL", ORIGIN);
    vi.stubEnv("AUTH_SECRET", "another secret");
    expect(refusedClient(id, LOCAL)).toBe(UNKNOWN_APP);
  });

  it("asks for ninety days, and then says what to do", () => {
    const start = 1_800_000_000_000;
    const id = idFor([LOCAL], start);
    expect(
      refusedClient(id, LOCAL, start + REGISTRATION_DAYS * DAY - 1),
    ).toBeNull();
    expect(refusedClient(id, LOCAL, start + REGISTRATION_DAYS * DAY)).toBe(
      REGISTERED_LONG_AGO,
    );
  });

  it("is short enough for the way through the sign-in, or is not given out", () => {
    const most = idFor(
      Array.from(
        { length: 10 },
        (_, n) => `http://127.0.0.1:6553${n % 5}/oauth/callback/number-${n}`,
      ),
      undefined,
      "Имя приложения ".repeat(10),
    );
    expect(most.length).toBeLessThanOrEqual(1500);
  });

  it("is told apart from the same app's last one only by what cannot change", () => {
    const [a, b] = [
      idFor([GROK], 1_800_000_000_000, "Grok"),
      idFor([GROK], 1_800_000_100_000, "Grok"),
    ];
    expect(a).not.toBe(b);
    expect(sameApp({ id: a, name: "Grok" }, { id: b, name: "Grok" })).toBe(
      true,
    );
    expect(sameApp({ id: a, name: "Grok" }, { id: b, name: "Other" })).toBe(
      false,
    );
    // Two that say nothing of themselves are two, and each is still itself.
    expect(sameApp({ id: a, name: null }, { id: b, name: null })).toBe(false);
    expect(sameApp({ id: a, name: null }, { id: a, name: null })).toBe(true);
    // A registered one cannot pass for one that shows a document, whatever its name.
    expect(
      sameApp(
        { id: "https://claude.ai/oauth/x", name: "Claude" },
        { id: b, name: "Claude" },
      ),
    ).toBe(false);
  });
});
