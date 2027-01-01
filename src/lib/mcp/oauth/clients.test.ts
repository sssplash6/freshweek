import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetHits } from "@/lib/mcp/limits";
import {
  fetchClientDocument,
  TIMEOUT_MS,
  type FetchDocument,
} from "@/lib/mcp/oauth/client-document";
import {
  allowedRedirect,
  clientFrom,
  forgetClients,
  redirectListed,
} from "@/lib/mcp/oauth/clients";

const ID = "https://chatgpt.com/oauth/abc/client.json";
const CALLBACK = "https://chatgpt.com/connector/oauth/abc_-1";

beforeEach(() => {
  forgetClients();
  forgetHits();
  vi.stubEnv("MCP_STATIC_CLIENT_ID", "");
  vi.stubEnv("MCP_CLIENT_HOSTS", "");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const serving = (body: unknown, maxAgeSeconds: number | null = null) =>
  vi.fn<FetchDocument>(async () => ({ body, maxAgeSeconds }));
const good = {
  client_id: ID,
  client_name: "ChatGPT",
  redirect_uris: [CALLBACK],
};

describe("where a person may be sent back to", () => {
  it("is Claude, ChatGPT and their own computer", () => {
    for (const uri of [
      "https://claude.ai/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      CALLBACK,
      "http://localhost/callback",
      "http://localhost:3118/callback",
      "http://127.0.0.1:65535/callback",
    ])
      expect(allowedRedirect(uri), uri).toBe(true);
  });

  it("is nowhere else", () => {
    for (const uri of [
      "http://claude.ai/api/mcp/auth_callback",
      "https://claude.com/api/mcp/auth_callback",
      "https://CLAUDE.ai/api/mcp/auth_callback",
      "https://chatgpt.com/connector/oauth/",
      "https://chatgpt.com/connector/oauth/a%2Fb",
      "https://chatgpt.com/connector/oauth/a#b",
      `${CALLBACK}\n`,
      "https://localhost:3118/callback",
      "http://localhost:3118/callback/",
      "http://localhost:/callback",
      "http://localhost:3118/callback?x=1",
      "http://localhost.evil.example/callback",
      "http://127.0.0.2:3118/callback",
      "http://[::1]:3118/callback",
      "freshweek://auth",
    ])
      expect(allowedRedirect(uri), uri).toBe(false);
  });

  it("matches the document letter for letter, but for a loopback port", () => {
    const listed = [CALLBACK, "http://localhost:3000/callback"];
    expect(redirectListed(CALLBACK, listed)).toBe(true);
    expect(redirectListed(`${CALLBACK}2`, listed)).toBe(false);
    expect(redirectListed("http://localhost:41234/callback", listed)).toBe(
      true,
    );
    expect(redirectListed("http://127.0.0.1:41234/callback", listed)).toBe(
      false,
    );
  });
});

describe("an app's document", () => {
  it("is believed about its redirects, and its name is kept apart from its host", async () => {
    expect(await clientFrom(ID, CALLBACK, "somebody", serving(good))).toEqual({
      id: ID,
      host: "chatgpt.com",
      name: "ChatGPT",
    });
  });

  it("puts no line of its own in the log, and no odd character in its name", async () => {
    const app = await clientFrom(
      ID,
      CALLBACK,
      "somebody",
      serving({ ...good, client_name: "Chat\r\n\u0000\u001b[31mGPT" }),
    );
    expect(app).toMatchObject({ name: "Chat [31mGPT" });

    forgetClients();
    const said = vi
      .fn<FetchDocument>()
      .mockRejectedValue(
        new Error("not JSON: x\r\n[mcp] connected\u2028[mcp] ended"),
      );
    expect(await clientFrom(ID, CALLBACK, "somebody", said)).toHaveProperty(
      "refused",
    );
    const written = vi.mocked(console.warn).mock.lastCall!.join(" ");
    expect(written).toContain("x [mcp] connected [mcp] ended");
    expect(written).not.toMatch(/[\r\n\u2028]/);
  });

  it.each<[string, unknown]>([
    [
      "claims another address",
      { ...good, client_id: "https://chatgpt.com/oauth/other/client.json" },
    ],
    ["claims none", { redirect_uris: [CALLBACK] }],
    ["lists no redirects", { client_id: ID }],
    [
      "lists something else as redirects",
      { client_id: ID, redirect_uris: [1] },
    ],
    ["is a list", [good]],
    ["is nothing", null],
  ])("is refused when it %s", async (_, body) => {
    expect(
      await clientFrom(ID, CALLBACK, "somebody", serving(body)),
    ).toHaveProperty("refused");
  });

  it("is refused when it cannot be read, and asked for again after a minute and not before", async () => {
    const down = vi
      .fn<FetchDocument>()
      .mockRejectedValueOnce(new Error("answered 503"))
      .mockResolvedValue({ body: good, maxAgeSeconds: null });
    expect(await clientFrom(ID, CALLBACK, "somebody", down, 0)).toHaveProperty(
      "refused",
    );
    expect(
      await clientFrom(ID, CALLBACK, "somebody", down, 59_999),
    ).toHaveProperty("refused");
    expect(down).toHaveBeenCalledTimes(1);
    expect(
      await clientFrom(ID, CALLBACK, "somebody", down, 60_000),
    ).toHaveProperty("id");
  });

  it("is asked for once by people who open the page together", async () => {
    const fetcher = serving(good, 0);
    const answers = await Promise.all(
      ["a", "b", "c"].map((who) => clientFrom(ID, CALLBACK, who, fetcher)),
    );
    expect(answers.every((answer) => "id" in answer)).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("is looked up a few times a minute for one person, which is nothing to anybody else", async () => {
    const fetcher = vi.fn<FetchDocument>(async (url) => ({
      body: { ...good, client_id: url },
      maxAgeSeconds: null,
    }));
    const at = (n: number) => `https://chatgpt.com/oauth/miss${n}`;
    for (let n = 0; n < 30; n++)
      await clientFrom(at(n), CALLBACK, "a loop", fetcher);
    expect(fetcher).toHaveBeenCalledTimes(10);
    // Refused for them, and not remembered against the app.
    expect(
      await clientFrom(at(29), CALLBACK, "a loop", fetcher),
    ).toHaveProperty("refused");
    expect(
      await clientFrom(at(29), CALLBACK, "somebody", fetcher),
    ).toHaveProperty("id");
    // One already read costs nothing, so they can still connect it.
    expect(await clientFrom(at(0), CALLBACK, "a loop", fetcher)).toHaveProperty(
      "id",
    );
  });

  it("is kept for as long as it says, and never over an hour", async () => {
    const reads = async (maxAge: number | null, seconds: number) => {
      forgetClients();
      const fetcher = serving(good, maxAge);
      await clientFrom(ID, CALLBACK, "somebody", fetcher, 0);
      await clientFrom(ID, CALLBACK, "somebody", fetcher, seconds * 1000);
      return fetcher.mock.calls.length;
    };
    expect(await reads(null, 3599)).toBe(1);
    expect(await reads(null, 3600)).toBe(2);
    expect(await reads(86_400, 3600)).toBe(2);
    expect(await reads(60, 61)).toBe(2);
    expect(await reads(0, 0)).toBe(2);
  });
});

describe("reading it", () => {
  const answer = (body: BodyInit | null, init: ResponseInit = {}) => {
    const fetch = vi.fn(async (...args: [string, RequestInit]) => {
      void args;
      return new Response(body, {
        headers: { "Content-Type": "application/json" },
        ...init,
      });
    });
    vi.stubGlobal("fetch", fetch);
    return fetch;
  };

  it("follows no redirect and does not wait for ever", async () => {
    const fetch = answer(JSON.stringify(good), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      },
    });
    expect(await fetchClientDocument(ID)).toEqual({
      body: good,
      maxAgeSeconds: 300,
    });
    const options = fetch.mock.calls[0][1];
    expect(options.redirect).toBe("error");
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("gives up on a host that starts its answer and goes quiet, and lets the connection go", async () => {
    vi.useFakeTimers();
    const cancelled = vi.fn();
    // Never looks at the signal, as a body whose signal was collected does not.
    answer(
      new ReadableStream({
        start: (body) =>
          body.enqueue(new TextEncoder().encode('{"client_id":')),
        cancel: cancelled,
      }),
    );
    const read = fetchClientDocument(ID).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(cancelled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await read).toBe("took over 5 seconds");
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it("gives up on a host that never answers", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    const read = fetchClientDocument(ID).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(await read).toBe("took over 5 seconds");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up on anything but a small JSON document", async () => {
    answer("<html>", { headers: { "Content-Type": "text/html" } });
    await expect(fetchClientDocument(ID)).rejects.toThrow("not JSON");
    answer("{}", {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
    await expect(fetchClientDocument(ID)).rejects.toThrow("404");
    answer("not json");
    await expect(fetchClientDocument(ID)).rejects.toThrow();
    // Without a length to go by, so it has to be counted on the way in.
    let sent = 0;
    answer(
      new ReadableStream({
        pull(controller) {
          sent += 1;
          controller.enqueue(new Uint8Array(16 * 1024));
          if (sent > 1000) controller.close();
        },
      }),
    );
    await expect(fetchClientDocument(ID)).rejects.toThrow("bytes");
    expect(sent).toBeLessThan(10);
  });
});
