import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encode } from "next-auth/jwt";
import type { NextRequest } from "next/server";
import { auth, handlers, signIn as startSignIn } from "@/auth";
import { actAs, actingUserId } from "@/lib/acting-as";
import { prisma } from "@/lib/prisma";

// The real `auth` of src/auth.ts, which every other test stands in for.

const COOKIE = "authjs.session-token";
const { SECRET, jar } = vi.hoisted(() => {
  // Read when Auth.js is loaded.
  const SECRET = "a secret for the tests";
  process.env.AUTH_SECRET = SECRET;
  process.env.AUTH_URL = "http://week.test";
  process.env.AUTH_GOOGLE_ID = "a-client-id";
  process.env.AUTH_GOOGLE_SECRET = "a-client-secret";
  /** `set` is what the server put in the browser's cookies. */
  const jar = { headers: new Headers(), set: new Map<string, string>() };
  return { SECRET, jar };
});
vi.mock("next/headers", () => ({
  headers: async () => jar.headers,
  cookies: async () => ({
    set: (name: string, value: string) => void jar.set.set(name, value),
    get() {},
    getAll: () => [],
  }),
}));

const makeUser = (n: number) =>
  prisma.user.create({
    data: {
      email: `person-${n}@test.invalid`,
      name: `Person ${n}`,
      image: "https://img.test/x",
    },
  });

beforeEach(() => {
  jar.headers = new Headers({ host: "week.test" });
  jar.set.clear();
});

async function signIn(user: Awaited<ReturnType<typeof makeUser>>) {
  const token = await encode({
    token: {
      sub: user.id,
      name: user.name,
      email: user.email,
      picture: user.image,
    },
    secret: SECRET,
    salt: COOKIE,
  });
  jar.headers = new Headers({
    host: "week.test",
    cookie: `${COOKIE}=${token}`,
  });
}

describe("auth()", () => {
  it("is nobody without a session, and the signed-in person with one", async () => {
    expect(await auth()).toBeNull();
    const user = await makeUser(1);
    await signIn(user);
    expect((await auth())?.user).toMatchObject({
      id: user.id,
      email: user.email,
    });
  });

  it("is the acting person inside actAs, in the shape a real session has", async () => {
    const [signedIn, acting] = [await makeUser(1), await makeUser(2)];
    await signIn(acting);
    const real = (await auth())!;
    await signIn(signedIn);
    const acted = (await actAs(acting.id, () => auth()))!;
    expect(acted.user).toEqual(real.user);
    expect(Object.keys(acted).sort()).toEqual(Object.keys(real).sort());
    // Both thirty days from now, and written the same way.
    const apart = Date.parse(acted.expires) - Date.parse(real.expires);
    expect(Math.abs(apart)).toBeLessThan(60_000);
    expect(acted.expires).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    // Over with the work, and never the person whose browser it is.
    expect((await auth())?.user?.id).toBe(signedIn.id);
    expect(actingUserId()).toBeUndefined();
  });

  it("reads their name and email now, since the email decides what they may do", async () => {
    const user = await makeUser(1);
    await actAs(user.id, async () => {
      await prisma.user.update({
        where: { id: user.id },
        data: { name: "Renamed", email: "moved@test.invalid" },
      });
      expect((await auth())?.user).toMatchObject({
        name: "Renamed",
        email: "moved@test.invalid",
      });
      await prisma.user.delete({ where: { id: user.id } });
      expect(await auth()).toBeNull();
    });
  });

  it("keeps people apart who act at the same moment", async () => {
    const people = await Promise.all(
      Array.from({ length: 10 }, (_, n) => makeUser(n)),
    );
    const seen = await Promise.all(
      people.map(({ id }) =>
        actAs(id, async () => {
          const before = (await auth())?.user?.id;
          await new Promise((resolve) =>
            setTimeout(resolve, Math.random() * 20),
          );
          return [before, (await auth())?.user?.id];
        }),
      ),
    );
    expect(seen).toEqual(people.map(({ id }) => [id, id]));
  });

  it("is still Auth.js's own when it wraps a handler, acting or not", async () => {
    const [browser, acting] = [await makeUser(1), await makeUser(2)];
    await signIn(browser);
    const handler = auth((req) =>
      Response.json({ id: req.auth?.user?.id ?? null }),
    );
    const { NextRequest: Request } = await import("next/server");
    const request = new Request("http://week.test/x", {
      headers: jar.headers,
    }) as NextRequest;
    const answer = await actAs(acting.id, async () =>
      handler(request, {} as never),
    );
    expect(await (answer as Response).json()).toEqual({ id: browser.id });
  });
});

/**
 * Google, as far as Auth.js can tell: its discovery document, and a token
 * address that says who was picked on its account chooser.
 */
const google =
  (who: { sub: string; email: string }) => async (url: unknown) => {
    const at = String(url instanceof Request ? url.url : url);
    const issuer = "https://accounts.google.com";
    if (at.endsWith("/.well-known/openid-configuration"))
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/o/oauth2/v2/auth`,
        token_endpoint: "https://oauth2.googleapis.com/token",
        userinfo_endpoint: "https://openidconnect.googleapis.com/v1/userinfo",
        jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
      });
    if (at !== "https://oauth2.googleapis.com/token")
      throw new Error(`Nothing should have asked for ${at}`);
    const now = Math.floor(Date.now() / 1000);
    const part = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const claims = {
      ...who,
      iss: issuer,
      aud: "a-client-id",
      iat: now,
      exp: now + 3600,
      name: who.email.split("@")[0],
    };
    return Response.json({
      access_token: "from-google",
      token_type: "Bearer",
      expires_in: 3600,
      id_token: `${part({ alg: "RS256" })}.${part(claims)}.${part("signature")}`,
    });
  };

/** One browser: Continue with Google, pick `who`, and be sent back. Returns who it is signed in as, and where it landed. */
async function throughGoogle(who: { sub: string; email: string }) {
  vi.stubGlobal("fetch", google(who));
  const cookies = new Map(
    (jar.headers.get("cookie") ?? "")
      .split("; ")
      .filter(Boolean)
      .map((pair) => {
        const at = pair.indexOf("=");
        return [pair.slice(0, at), pair.slice(at + 1)] as const;
      }),
  );
  const send = () =>
    [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");

  const asked = new URL(
    await startSignIn("google", { redirectTo: "/connect", redirect: false }),
  );
  expect(asked.origin).toBe("https://accounts.google.com");
  for (const [name, value] of jar.set) cookies.set(name, value);

  const back = new URL("http://week.test/api/auth/callback/google?code=x");
  const state = asked.searchParams.get("state");
  if (state) back.searchParams.set("state", state);
  const { NextRequest: Request } = await import("next/server");
  const res = await handlers.GET(
    new Request(back, { headers: { host: "week.test", cookie: send() } }),
  );
  for (const line of res.headers.getSetCookie()) {
    const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
    if (value) cookies.set(name, value);
    else cookies.delete(name);
  }
  jar.headers = new Headers({ host: "week.test", cookie: send() });
  jar.set.clear();
  return {
    email: (await auth())?.user?.email,
    to: res.headers.get("location")!.replace("http://week.test", ""),
  };
}

describe("signing in with Google while somebody is signed in", () => {
  const alice = { sub: "google-alice", email: "alice@freshman.academy" };
  const carol = { sub: "google-carol", email: "carol@freshman.academy" };
  const outsider = { sub: "google-outsider", email: "outsider@gmail.test" };
  const signedOut = () => (jar.headers = new Headers({ host: "week.test" }));
  /** Every Google account FreshWeek knows, and whose person it opens. */
  const accounts = async () =>
    (
      await prisma.account.findMany({
        orderBy: { providerAccountId: "asc" },
        include: { user: { select: { email: true } } },
      })
    ).map((one) => [one.providerAccountId, one.user.email]);

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // Auth.js would add the second Google account to the first person, who is
  // never told: from then on it opens FreshWeek as them.
  it("makes a stranger an account of their own, and gives them nobody else's", async () => {
    await throughGoogle(alice);
    expect(await throughGoogle(outsider)).toEqual({
      email: outsider.email,
      to: "/connect",
    });
    const own = [
      [alice.sub, alice.email],
      [outsider.sub, outsider.email],
    ];
    expect(await accounts()).toEqual(own);
    const made = await prisma.user.findUniqueOrThrow({
      where: { email: outsider.email },
    });
    expect(made.approvedAt).toBeNull();
    // The same from a browser that never saw the first person.
    signedOut();
    expect((await throughGoogle(outsider)).email).toBe(outsider.email);
    signedOut();
    expect((await throughGoogle(alice)).email).toBe(alice.email);
    expect(await accounts()).toEqual(own);
  });

  it("switches to somebody who already has an account, and goes on where they were going", async () => {
    await throughGoogle(carol);
    signedOut();
    await throughGoogle(alice);
    expect(await throughGoogle(carol)).toEqual({
      email: carol.email,
      to: "/connect",
    });
    expect(await accounts()).toEqual([
      [alice.sub, alice.email],
      [carol.sub, carol.email],
    ]);
  });
});
