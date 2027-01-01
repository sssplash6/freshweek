import { encode } from "next-auth/jwt";
import { NextRequest, type NextFetchEvent } from "next/server";
import { unstable_doesMiddlewareMatch as doesProxyMatch } from "next/experimental/testing/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ConnectPage from "@/app/connect/page";
import UploadPage from "@/app/connect/upload/[id]/page";
import { GET as authorize } from "@/app/oauth/authorize/route";
import { redirectTarget } from "@/lib/mcp/define";
import proxy, { config } from "@/proxy";
import { session } from "@/test/auth";

vi.mock("@/auth", () => import("@/test/auth"));

// The real Auth.js, with the site's own route rules (src/auth.config.ts). It
// reads its settings when it is loaded, and Next puts AsyncLocalStorage on the
// global object before it loads anything.
const { ORIGIN, SECRET } = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  Object.assign(globalThis, { AsyncLocalStorage });
  const ORIGIN = "https://week.test";
  const SECRET = "a secret for the tests";
  process.env.AUTH_SECRET = SECRET;
  process.env.AUTH_URL = ORIGIN;
  return { ORIGIN, SECRET };
});
const COOKIE = "__Secure-authjs.session-token";

beforeEach(() => {
  vi.stubEnv("MCP_ENABLED", "1");
});

async function ask(path: string, { signedIn = false } = {}) {
  const headers = new Headers();
  if (signedIn) {
    const token = await encode({
      token: { sub: "somebody", email: "somebody@test.invalid" },
      secret: SECRET,
      salt: COOKIE,
    });
    headers.set("Cookie", `${COOKIE}=${token}`);
  }
  const request = new NextRequest(new URL(path, ORIGIN), { headers });
  const res = (await proxy(request, {} as NextFetchEvent)) as Response;
  const location = res.headers.get("location");
  const rewrite = res.headers.get("x-middleware-rewrite");
  return {
    to: location && location.replace(ORIGIN, ""),
    rewrittenTo: rewrite && new URL(rewrite).pathname,
    cookies: res.headers.get("set-cookie"),
  };
}

const PASSED = { to: null, rewrittenTo: null, cookies: null };

describe("the pages", () => {
  it("still ask a signed-out visitor to sign in", async () => {
    for (const path of ["/dashboard", "/onboarding", "/admin", "/guidelines"]) {
      expect((await ask(path)).to, path).toMatch(/^\/signin/);
    }
    expect((await ask("/signin")).to).toBeNull();
    expect((await ask("/dashboard", { signedIn: true })).to).toBeNull();
  });

  it("send somebody already signed in on to where they were going, on this site only", async () => {
    const from = async (query: string) =>
      (await ask(`/signin${query}`, { signedIn: true })).to;
    expect(await from("")).toBe("/dashboard");
    expect(await from("?next=%2Fconnect%2Fupload%2Fx")).toBe(
      "/connect/upload/x",
    );
    expect(await from("?next=%2Foauth%2Fauthorize%3Fa%3D1%26b%3D2")).toBe(
      "/oauth/authorize?a=1&b=2",
    );
    for (const bad of [
      "https://evil.example",
      "//evil.example",
      "/.//evil.example",
      "/signin",
    ]) {
      expect(await from(`?next=${encodeURIComponent(bad)}`), bad).toBe(
        "/dashboard",
      );
    }
  });
});

describe("the MCP connector's addresses", () => {
  const MACHINE = [
    "/mcp",
    "/mcp/compact",
    "/oauth/token",
    "/oauth/revoke",
    "/oauth/authorize?client_id=x",
    "/oauth/register",
    // A person opens this one, but its address holds a code (src/proxy.ts).
    "/connect/telegram?code=x",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp/compact",
    "/.well-known/oauth-authorization-server",
    "/.well-known/openid-configuration",
  ];
  const PEOPLE = ["/connect", "/connect/upload/x", "/connect/upload/x.png"];

  // The switch is asked in the proxy, so an address the matcher passes over
  // would be one it does not turn off.
  it("are all ones the proxy is asked about, with a dot or without", () => {
    const asked = (url: string) =>
      doesProxyMatch({ config, nextConfig: {}, url });
    for (const path of [...MACHINE, ...PEOPLE]) {
      expect(asked(path.split("?")[0]), path).toBe(true);
    }
    expect(asked("/_next/static/x.js")).toBe(false);
    expect(asked("/api/auth/session")).toBe(false);
  });

  it("never send an app to sign in, and set no cookie, once it is on", async () => {
    for (const path of MACHINE) expect(await ask(path), path).toEqual(PASSED);
    // Not even one that brought a person's cookie: it is not looked at.
    expect(await ask("/mcp", { signedIn: true })).toEqual(PASSED);
  });

  it("do not exist while it is off, whoever asks", async () => {
    for (const value of ["", "0", "true"]) {
      vi.stubEnv("MCP_ENABLED", value);
      for (const path of [...MACHINE, ...PEOPLE]) {
        const signedIn = value === "0";
        expect((await ask(path, { signedIn })).rewrittenTo, path).toBe(
          "/no-such-page",
        );
      }
    }
    // And nothing else goes with them.
    expect((await ask("/dashboard")).to).toMatch(/^\/signin/);
    expect((await ask("/mcpx")).rewrittenTo).toBeNull();
  });
});

// The session is a cookie good for thirty days, and an account can be deleted
// on any of them. The proxy sees only the cookie and the page only the account.
describe("a session whose account is gone", () => {
  const ASK = `/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: "https://claude.ai/oauth/x",
    redirect_uri: "https://claude.ai/api/mcp/auth_callback",
  })}`;
  it.each<[string, () => Promise<unknown>]>([
    ["/connect", () => ConnectPage()],
    [
      "/connect/upload/x",
      () => UploadPage({ params: Promise.resolve({ id: "x" }) }),
    ],
    [ASK, () => authorize(new Request(`${ORIGIN}${ASK}`))],
  ])("ends at the sign-in page, on the way to %s", async (path, open) => {
    session.mockResolvedValue({
      user: { id: "somebody", email: "somebody@test.invalid" },
      expires: "2100-01-01T00:00:00Z",
    });
    expect((await ask(path, { signedIn: true })).to).toBeNull();
    const signin = redirectTarget(await open().catch((error) => error))!;
    expect(new URL(signin, ORIGIN).pathname).toBe("/signin");
    expect(new URL(signin, ORIGIN).searchParams.get("next")).toBe(path);
    // Shown to them, with that cookie: sent back, they would go round for ever.
    expect(await ask(signin, { signedIn: true })).toMatchObject({ to: null });
  });
});
