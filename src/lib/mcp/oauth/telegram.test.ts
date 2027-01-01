import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/connect/telegram/route";
import {
  clientFrom,
  refusedClient,
  UNKNOWN_APP,
  WRONG_RETURN,
} from "@/lib/mcp/oauth/clients";
import { register } from "@/lib/mcp/oauth/registration";
import {
  openBotWith,
  STAFF_BOT_ID,
  telegramBot,
} from "@/lib/mcp/oauth/telegram";

const ORIGIN = "https://week.test";
const RETURN = `${ORIGIN}/connect/telegram`;
const CODE = "Zk3-_x9QvT0aBcDeFgHiJkLmNoPqRsTuVwXyZ012345";

beforeEach(() => {
  vi.stubEnv("MCP_ENABLED", "1");
  vi.stubEnv("AUTH_URL", ORIGIN);
  vi.stubEnv("AUTH_SECRET", "a secret for the tests");
  vi.stubEnv("MCP_STATIC_CLIENT_ID", "");
  vi.stubEnv("MCP_CLIENT_HOSTS", "");
  vi.stubEnv("MCP_TELEGRAM_BOT", "example_staff_bot");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("the bot's name", () => {
  it("is one Telegram would give out", () => {
    for (const name of [
      "example_staff_bot",
      "ExampleBot",
      "a1bot",
      `a${"b".repeat(28)}bot`,
    ]) {
      vi.stubEnv("MCP_TELEGRAM_BOT", name);
      expect(telegramBot(), name).toBe(name);
    }
  });

  it("is nothing that could bend the link, and then the bot is off", () => {
    for (const name of [
      "",
      " ",
      "@example_bot",
      "abot",
      `a${"b".repeat(29)}bot`,
      "1example_bot",
      "_example_bot",
      "example",
      "example-bot",
      "example bot",
      "x/../evil_bot",
      "x?start=y&bot",
      "x#bot",
      "evil.example/x_bot",
      "https://t.me/example_bot",
      "example\nbot",
      "examplebot\nx",
      "exаmple_bot",
    ]) {
      vi.stubEnv("MCP_TELEGRAM_BOT", name);
      expect(telegramBot(), JSON.stringify(name)).toBeNull();
      expect(
        GET(
          new Request(
            `${RETURN}?${new URLSearchParams({ code: CODE, iss: ORIGIN })}`,
          ),
        ).status,
      ).toBe(404);
      expect(refusedClient(STAFF_BOT_ID, RETURN)).toBe(UNKNOWN_APP);
    }
  });
});

describe("the bot as an app", () => {
  it("may go back to our own page, and is shown by its name", async () => {
    expect(await clientFrom(STAFF_BOT_ID, RETURN, "somebody")).toEqual({
      id: STAFF_BOT_ID,
      host: "t.me",
      name: "@example_staff_bot",
    });
  });

  it("may go nowhere else, listed or not", () => {
    for (const uri of [
      "https://claude.ai/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://grok.com/connectors-oauth-exchange-code/",
      "http://localhost/callback",
      "http://127.0.0.1:5000/callback",
      "https://evil.example/connect/telegram",
      "http://week.test/connect/telegram",
      "https://WEEK.test/connect/telegram",
      "https://week.test:443/connect/telegram",
      "https://week.test./connect/telegram",
      "https://x@week.test/connect/telegram",
      `${RETURN}/`,
      `${RETURN}?x=1`,
      `${RETURN}#x`,
      `${ORIGIN}/connect/../connect/telegram`,
      `${ORIGIN}/connect%2Ftelegram`,
      `${ORIGIN}/connect`,
      "https://t.me/example_staff_bot",
      "",
    ])
      expect(refusedClient(STAFF_BOT_ID, uri), uri).toBe(WRONG_RETURN);
  });

  it("shares its page with no other app, whatever it says of itself", async () => {
    vi.stubEnv("MCP_STATIC_CLIENT_ID", "by-hand");
    vi.stubEnv("MCP_CLIENT_HOSTS", "tools.example, week.test");
    const made = register({ redirect_uris: ["http://127.0.0.1/callback"] }) as {
      client_id: string;
    };
    for (const origin of [ORIGIN, "http://localhost:3000"]) {
      vi.stubEnv("AUTH_URL", origin);
      const page = `${origin}/connect/telegram`;
      expect(refusedClient(STAFF_BOT_ID, page)).toBeNull();
      const lists = async (url: string) => ({
        body: { client_id: url, redirect_uris: [page] },
        maxAgeSeconds: null,
      });
      for (const id of [
        "https://claude.ai/oauth/client",
        "https://chatgpt.com/oauth/client.json",
        "https://tools.example/client.json",
        "https://week.test/client.json",
        "by-hand",
        made.client_id,
      ]) {
        expect(
          await clientFrom(id, page, "somebody", lists),
          id,
        ).toHaveProperty("refused");
      }
      expect(register({ redirect_uris: [page] })).toMatchObject({
        error: "invalid_redirect_uri",
      });
    }
  });

  it("keeps its id, even from the setting for one set up by hand", () => {
    vi.stubEnv("MCP_STATIC_CLIENT_ID", STAFF_BOT_ID);
    expect(
      refusedClient(STAFF_BOT_ID, "https://claude.ai/api/mcp/auth_callback"),
    ).toBe(WRONG_RETURN);
    vi.stubEnv("MCP_TELEGRAM_BOT", "");
    expect(
      refusedClient(STAFF_BOT_ID, "https://claude.ai/api/mcp/auth_callback"),
    ).toBe(UNKNOWN_APP);
  });
});

describe("the page that passes the code on", () => {
  const open = (params: Record<string, string> | string) =>
    GET(new Request(`${RETURN}?${new URLSearchParams(params)}`));
  const links = (html: string) =>
    [...html.matchAll(/href="([^"]*)"/g)].map(([, href]) => href);

  it("has one link, to the bot and with the whole code in it", async () => {
    const log = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "info"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "warn").mockClear(),
    ];
    const res = open({ code: CODE, iss: ORIGIN });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(links(html)).toEqual([
      `https://t.me/example_staff_bot?start=w_${CODE}`,
    ]);
    expect(html).toContain("Never send the code to anybody");
    expect(html).toContain(
      "Only press this if you started it yourself in Telegram",
    );
    // Once: in the link, and not in the title or the text.
    expect(html.split(CODE)).toHaveLength(2);
    for (const spy of log) expect(spy).not.toHaveBeenCalled();
  });

  it("is not kept, framed or scripted, loads nothing, and tells Telegram nothing", async () => {
    for (const res of [
      open({ code: CODE, iss: ORIGIN }),
      open({ error: "access_denied" }),
      open({}),
    ]) {
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      const csp = res.headers.get("content-security-policy")!;
      for (const rule of [
        "default-src 'none'",
        "frame-ancestors 'none'",
        "form-action 'none'",
      ])
        expect(csp).toContain(rule);
      expect(await res.text()).not.toMatch(
        /<script|<img|<link|<iframe|src=|url\(|@import|http-equiv/i,
      );
    }
  });

  it("takes only what looks like a code, so nothing can bend the link", async () => {
    for (const code of [
      "",
      "short",
      "x".repeat(15),
      "x".repeat(63),
      `${CODE}&start=evil`,
      `${CODE}#x`,
      `${CODE}/../x`,
      `${CODE}"onclick="x`,
      `<script>${CODE}</script>`,
      `${CODE}\n`,
      ` ${CODE}`,
      `${CODE}%26`,
      "кодкодкодкодкодкод",
    ]) {
      expect(
        openBotWith("example_staff_bot", code),
        JSON.stringify(code),
      ).toBeNull();
      const res = open({ code, iss: ORIGIN });
      expect(res.status).toBe(400);
      expect(links(await res.text())).toEqual([
        "https://t.me/example_staff_bot",
      ]);
    }
    for (const code of ["x".repeat(16), "x".repeat(62)]) {
      const start = new URL(
        openBotWith("example_staff_bot", code)!,
      ).searchParams.get("start")!;
      expect(start).toBe(`w_${code}`);
      expect(start.length).toBeLessThanOrEqual(64);
    }
  });

  it("takes only an answer of ours, whole and once", async () => {
    for (const params of [
      `code=${CODE}`,
      `code=${CODE}&iss=https://evil.example`,
      `code=${CODE}&iss=${ORIGIN}/`,
      `code=${CODE}&code=${CODE}&iss=${ORIGIN}`,
      `code=${CODE}&iss=${ORIGIN}&iss=${ORIGIN}`,
      `iss=${ORIGIN}`,
    ]) {
      const res = open(params);
      expect(res.status, params).toBe(400);
      expect(await res.text()).not.toContain(CODE);
    }
  });

  it("says plainly that nothing was connected, and repeats nothing it was sent", async () => {
    const cancelled = open({ error: "access_denied", iss: ORIGIN });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.text()).toContain(
      "You chose Cancel, so nothing was connected.",
    );
    const both = await open({
      error: "<b>odd</b>",
      error_description: "Call this number",
      code: CODE,
      iss: ORIGIN,
      bot: "evil_bot",
    }).text();
    for (const word of [CODE, "odd", "Call this", "evil_bot"])
      expect(both).not.toContain(word);
    expect(links(both)).toEqual(["https://t.me/example_staff_bot"]);
  });
});
