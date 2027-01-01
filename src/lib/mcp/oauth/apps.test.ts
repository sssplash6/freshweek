import { describe, expect, it } from "vitest";

import {
  AI_APPS,
  allowedRedirect,
  APP_HOSTS,
  goesToProgram,
  isLoopback,
  loopback,
  strayState,
} from "@/lib/mcp/oauth/apps";
import { appName } from "@/lib/mcp/oauth/clients";

describe("the list of AI apps", () => {
  // Written out again here on purpose: a slip in the list sends people's codes
  // to somebody else, so adding an address means writing it twice.
  it("has exactly these addresses on the web", () => {
    const web = AI_APPS.flatMap((app) =>
      app.returns.flatMap((to) =>
        typeof to === "string"
          ? [to]
          : "via" in to
            ? [to.via]
            : "startsWith" in to
              ? [`${to.startsWith}*`]
              : [],
      ),
    );
    expect(web).toEqual([
      "https://claude.ai/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://chatgpt.com/connector/oauth/*",
      "https://www.perplexity.ai/rest/connections/oauth_callback",
      "https://enterprise.perplexity.ai/rest/connections/oauth_callback",
      "https://grok.com/connectors-oauth-exchange-code/",
      "https://callback.mistral.ai/v1/integrations_auth/oauth2_callback",
      "https://antigravity.google/oauth-callback",
      "https://antigravity.google.com/oauth/callback",
      "https://www.cursor.com/agents/mcp/oauth/callback",
      "https://vscode.dev/redirect",
      "https://insiders.vscode.dev/redirect",
    ]);
  });

  it("has exactly these documents", () => {
    expect(AI_APPS.flatMap((app) => app.documents ?? [])).toEqual([
      "https://claude.ai/oauth/",
      "https://claude.com/oauth/",
      "https://chatgpt.com/oauth/",
      "https://www.perplexity.ai/.well-known/mcp-client.json",
      "https://antigravity.google/oauth/client-metadata.json",
      "https://zed.dev/oauth/client-metadata.json",
      "https://cursor.com/oauth/mcp-client.json",
      "https://vscode.dev/oauth/client-metadata.json",
      "https://goose-docs.ai/oauth/client-metadata.json",
    ]);
  });

  it("writes every address the way a browser would, each host for one app", () => {
    const owner = new Map<string, string>();
    for (const app of AI_APPS) {
      const written = [
        ...(app.documents ?? []),
        ...app.returns.flatMap((to) =>
          typeof to === "string"
            ? [to]
            : "via" in to
              ? [to.via]
              : "startsWith" in to
                ? [to.startsWith]
                : [],
        ),
      ];
      for (const address of written) {
        const url = new URL(address);
        expect([url.href, url.protocol, url.search, url.hash], address).toEqual(
          [address, "https:", "", ""],
        );
        expect(owner.get(url.hostname) ?? app.name, address).toBe(app.name);
        owner.set(url.hostname, app.name);
      }
      for (const to of app.returns)
        if (typeof to === "object" && "on" in to) {
          for (const host of to.on)
            expect(loopback(`http://${host}:5000${to.path}`)).toEqual({
              host,
              path: to.path,
            });
        }
    }
    expect([...APP_HOSTS].sort()).toEqual([...owner.keys()].sort());
  });

  it("names each app by its host, and Claude and ChatGPT as before", () => {
    expect(
      [
        "claude.ai",
        "claude.com",
        "chatgpt.com",
        "grok.com",
        "localhost",
        "127.0.0.1",
        "[::1]",
        "t.me",
        "tools.example",
      ].map(appName),
    ).toEqual([
      "Claude",
      "Claude",
      "ChatGPT",
      "Grok",
      "An app on your computer",
      "An app on your computer",
      "An app on your computer",
      "Staff bot in Telegram",
      "tools.example",
    ]);
  });

  // These name a website, and the code still ends up with a program.
  it("knows the pages that only pass a person on to a program on their computer", () => {
    const pages = [
      "https://antigravity.google/oauth-callback",
      "https://vscode.dev/redirect",
      "https://insiders.vscode.dev/redirect",
    ];
    expect(
      AI_APPS.flatMap((app) =>
        app.returns.flatMap((to) =>
          typeof to === "object" && "via" in to ? [to.via] : [],
        ),
      ),
    ).toEqual(pages);
    for (const page of pages) {
      expect(
        [allowedRedirect(page), goesToProgram(page), isLoopback(page)],
        page,
      ).toEqual([true, true, false]);
      expect(
        [allowedRedirect(`${page}?x=1`), goesToProgram(`${page}/x`)],
        page,
      ).toEqual([false, false]);
    }
    expect(goesToProgram("http://127.0.0.1:5000/callback")).toBe(true);
    for (const site of [
      "https://claude.ai/api/mcp/auth_callback",
      "https://grok.com/connectors-oauth-exchange-code/",
      "https://antigravity.google.com/oauth/callback",
    ]) {
      expect(goesToProgram(site), site).toBe(false);
    }
  });

  it("lets VS Code's page pass a code on to VS Code and to nothing else", () => {
    for (const page of [
      "https://vscode.dev/redirect",
      "https://insiders.vscode.dev/redirect",
    ]) {
      for (const state of [
        "vscode://dynamicauthprovider/site.test/authorize?nonce%3D1",
        "vscode-insiders://dynamicauthprovider/site.test/authorize?nonce%3D1",
      ]) {
        expect(strayState(page, state), state).toBe(false);
      }
      for (const state of [
        null,
        "",
        "x",
        "vscode",
        "vscode:",
        "VSCODE://x",
        " vscode://x",
        "vscode.evil.example://x",
        "http://127.0.0.1:9999/steal",
        "https://evil.example/?vscode://x",
        "https://vscode.dev/x",
        "javascript:alert(1)//vscode://",
      ]) {
        expect(strayState(page, state), String(state)).toBe(true);
      }
    }
    // What another app keeps in its state is its own business.
    for (const uri of [
      "https://claude.ai/api/mcp/auth_callback",
      "https://antigravity.google/oauth-callback",
      "http://127.0.0.1/",
    ]) {
      expect(strayState(uri, "https://evil.example/")).toBe(false);
      expect(strayState(uri, null)).toBe(false);
    }
  });

  it("lets a listed address through and no other way of writing one", () => {
    const good = "https://grok.com/connectors-oauth-exchange-code/";
    expect(allowedRedirect(good)).toBe(true);
    for (const uri of [
      "https://grok.com/connectors-oauth-exchange-code",
      "https://grok.com/connectors-oauth-exchange-code/x",
      "https://grok.com/connectors-oauth-exchange-code/../x",
      "https://grok.com/%63onnectors-oauth-exchange-code/",
      "https://grok.com/connectors-oauth-exchange-code%2F",
      "https://grok.com./connectors-oauth-exchange-code/",
      "https://grok.com:443/connectors-oauth-exchange-code/",
      "https://grok.com:8443/connectors-oauth-exchange-code/",
      "https://GROK.com/connectors-oauth-exchange-code/",
      "HTTPS://grok.com/connectors-oauth-exchange-code/",
      "http://grok.com/connectors-oauth-exchange-code/",
      "https://grok.com@evil.example/connectors-oauth-exchange-code/",
      "https://grok.com\\@evil.example/connectors-oauth-exchange-code/",
      "https://user:pass@grok.com/connectors-oauth-exchange-code/",
      "https://grok.com.evil.example/connectors-oauth-exchange-code/",
      "https://evil.example/connectors-oauth-exchange-code/",
      `${good}#x`,
      `${good}?x=1`,
      `${good} `,
      ` ${good}`,
      `${good}\n`,
      "//grok.com/connectors-oauth-exchange-code/",
      "",
    ])
      expect(allowedRedirect(uri), JSON.stringify(uri)).toBe(false);
  });
});

describe("a program on the person's own computer", () => {
  it("is at one of three hosts, on any port and any plain path", () => {
    for (const uri of [
      "http://localhost/callback",
      "http://127.0.0.1:1/",
      "http://127.0.0.1:65535/oauth/callback",
      "http://[::1]:7777/oauth_callback",
      "http://localhost:6274/oauth/callback/debug",
    ]) {
      expect(isLoopback(uri), uri).toBe(true);
    }
  });

  it("is nothing that only looks like one", () => {
    for (const uri of [
      "https://localhost/callback",
      "http://localhost",
      "http://LOCALHOST/callback",
      "http://localhost./callback",
      "http://localhost.evil.example/callback",
      "http://localhost@evil.example/callback",
      "http://evil.example@localhost/callback",
      "http://localhost:80@evil.example/callback",
      "http://localhost:/callback",
      "http://localhost:65536/callback",
      "http://localhost:123456/callback",
      "http://localhost:-1/callback",
      "http://127.0.0.2/callback",
      "http://127.1/callback",
      "http://127.0.0.1.evil.example/callback",
      "http://2130706433/callback",
      "http://0x7f.0.0.1/callback",
      "http://0177.0.0.1/callback",
      "http://0.0.0.0/callback",
      "http://[::]/callback",
      "http://[::1%25lo]/callback",
      "http://[0:0:0:0:0:0:0:1]/callback",
      "http://[::ffff:127.0.0.1]/callback",
      "http://[::1]evil.example/callback",
      "http://localhost/a/../b",
      "http://localhost/./b",
      "http://localhost/..",
      "http://localhost//evil.example",
      "http://localhost/a%2Fb",
      "http://localhost/a%2e%2e/b",
      "http://localhost\\callback",
      "http://localhost/callback?x=1",
      "http://localhost/callback#x",
      "http://localhost/callback\n",
      "http://localhost/call back",
      "ftp://localhost/callback",
      "myapp://localhost/callback",
      "javascript:alert(1)//localhost/",
    ])
      expect(isLoopback(uri), JSON.stringify(uri)).toBe(false);
  });

  it("is never the staff bot's page, which on a developer's machine is at such an address", () => {
    for (const path of [
      "/connect/telegram",
      "/connect/telegram/",
      "/connect/telegram/x",
    ]) {
      for (const host of ["localhost", "127.0.0.1", "[::1]"])
        expect(isLoopback(`http://${host}:3000${path}`)).toBe(false);
    }
    expect(isLoopback("http://localhost:3000/connect/telegrams")).toBe(true);
  });
});
