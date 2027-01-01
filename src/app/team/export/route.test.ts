import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/prisma";
import { session } from "@/test/auth";
import { aPerson } from "@/test/mcp";
import type { User } from "@/generated/prisma/client";
import { GET } from "./route";

vi.mock("@/auth", () => import("@/test/auth"));
beforeEach(() => {
  vi.stubEnv("MCP_ENABLED", "1");
});
afterEach(() => {
  session.mockResolvedValue(null);
  vi.unstubAllEnvs();
});

const signIn = ({ id, email, name }: User) =>
  session.mockResolvedValue({
    user: { id, email, name },
    expires: "2099-01-01",
  } as Awaited<ReturnType<typeof session>>);
const get = (q: string) =>
  GET(
    new NextRequest(
      `http://localhost:3000/team/export?${new URLSearchParams({ q })}`,
    ),
  );

describe("GET /team/export", () => {
  it("is a workbook of the people the search finds", async () => {
    const me = await aPerson();
    const one = await aPerson({ name: "Exported Person" });
    signIn(me);
    const res = await get(one.email!);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename=".+\.xlsx"$/,
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    // The parts of the file are stored as they are, so its words can be read.
    const sheet = await res.text();
    expect(sheet).toContain(one.email);
    expect(sheet).not.toContain(me.email);
  });

  it("isn't there while the connector is off, for anybody", async () => {
    vi.stubEnv("MCP_ENABLED", "");
    expect((await get("")).status).toBe(404);
    signIn(await aPerson());
    expect((await get("")).status).toBe(404);
  });

  it("turns away a stranger, and somebody not yet approved", async () => {
    expect((await get("")).status).toBe(401);
    const pending = await aPerson();
    await prisma.user.update({
      where: { id: pending.id },
      data: { approvedAt: null },
    });
    signIn(pending);
    expect((await get("")).status).toBe(403);
  });
});
