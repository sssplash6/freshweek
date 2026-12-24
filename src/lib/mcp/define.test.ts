import { readdirSync, readFileSync } from "node:fs";

import { redirect } from "next/navigation";
import { describe, expect, it, vi } from "vitest";

import {
  actionRedirect,
  data,
  day,
  done,
  formOf,
  fromActionState,
  fromThrowing,
  image,
  link,
  pageOf,
  redirectTarget,
  refused,
  siteUrl,
  TURNED_AWAY,
} from "@/lib/mcp/define";
import { wordsOf } from "@/test/mcp";

vi.mock("@/auth", () => import("@/test/auth"));

describe("answers", () => {
  it("sends an object both ways, and the same both ways", () => {
    const at = new Date("2026-12-24T10:00:00.000Z");
    const result = data({ at, gone: undefined }, "1 of 1.");
    // On the clock everybody here goes by, which the instructions promise.
    expect(result.structuredContent).toEqual({ at: "2026-12-24T15:00+05:00" });
    expect(JSON.parse(wordsOf(result).split("\n")[0])).toEqual(
      result.structuredContent,
    );
    expect(wordsOf(result)).toContain("1 of 1.");
    expect(data([1, 2]).structuredContent).toBeUndefined();
  });

  it("says what was done, what was refused and which argument", () => {
    expect(done("Saved.").content).toEqual([{ type: "text", text: "Saved." }]);
    expect(done("Saved.", { id: "x" }).structuredContent).toEqual({
      message: "Saved.",
      id: "x",
    });
    expect(refused("Too long.", "note")).toEqual({
      isError: true,
      content: [{ type: "text", text: "note: Too long." }],
    });
    expect(image(new Uint8Array([1, 2]), "image/png").content[0]).toEqual({
      type: "image",
      data: "AQI=",
      mimeType: "image/png",
    });
  });

  it("links to this site and to no other", () => {
    expect(link("/meetings/x", "Open it.").structuredContent).toEqual({
      note: "Open it.",
      url: siteUrl("/meetings/x"),
    });
    for (const url of [
      "https://evil.example/x",
      "//evil.example/x",
      "javascript:alert(1)",
    ]) {
      expect(() => link(url, "Open it.")).toThrow(
        "Not an address on this site",
      );
    }
  });
});

describe("actionRedirect", () => {
  const goes = (to: string) => async () => redirect(to);
  const made = {
    to: ["/meetings/", "/dashboard"],
    worked: (id: string | null) => done(id ? `Made ${id}.` : "Saved."),
  };

  it("reads the address an action goes to when it works as success", async () => {
    expect(
      wordsOf(await actionRedirect(goes("/meetings/abc?tab=notes"), made)),
    ).toBe("Made abc.");
    expect(
      wordsOf(await actionRedirect(goes("/dashboard?saved=1"), made)),
    ).toBe("Saved.");
  });

  it("reads any other address as being turned away", async () => {
    for (const to of [
      "/signin",
      "/pending",
      "/",
      "/meetings/abc/more",
      "/meetings/",
    ]) {
      const result = await actionRedirect(goes(to), made);
      expect(result.isError, to).toBe(true);
      expect(wordsOf(result)).toBe(TURNED_AWAY);
    }
  });

  it("marks an address no gate sends people to, since the work may be done by then", async () => {
    const mark = async (to: string) =>
      (await actionRedirect(goes(to), made)).structuredContent;
    for (const gate of [
      "/signin",
      "/signin?next=%2Fx",
      "/pending",
      "/onboarding",
    ])
      expect(await mark(gate), gate).toBeUndefined();
    // The dashboard is where the setup form goes once it is saved.
    const saved = { to: "/meetings/", worked: made.worked };
    expect(
      (await actionRedirect(goes("/dashboard"), saved)).structuredContent,
    ).toEqual({ outcome: "unknown" });
    for (const other of ["/meetings/abc/more", "/", "/profile"])
      expect(await mark(other), other).toEqual({ outcome: "unknown" });
  });

  // `turnedAway` reads a gate's address as "nothing was done". So an action that
  // goes to one when it is FINISHED needs a tool that names that address as the
  // one that means it worked. An address that is worked out belongs here as well.
  it("knows every action that ends in a redirect", () => {
    const ends = readdirSync("src", { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .map((file) => ({ file, code: readFileSync(`src/${file}`, "utf8") }))
      .filter(({ code }) => /^"use server"/m.test(code))
      .flatMap(({ file, code }) =>
        [...code.matchAll(/\bredirect\((.*)\);/g)].map(
          ([, to]) => `${file} ${to}`,
        ),
      );
    // To the dashboard, since complete_onboarding sends no `next`.
    expect(ends).toEqual([
      'app/onboarding/actions.ts nextOrHome(formData.get("next"))',
    ]);
  });

  it("passes on a refusal, and a crash, and does not take silence for success", async () => {
    expect(
      wordsOf(await actionRedirect(async () => ({ error: "No." }), made)),
    ).toBe("No.");
    for (const run of [
      async () => {
        throw new Error("boom");
      },
      async () => ({ error: null }),
    ]) {
      await expect(actionRedirect(run, made)).rejects.toThrow();
    }
  });

  it("finds the address in what Next throws, whatever is in it", async () => {
    const thrown = await goes("/x?a=1;b=2")().catch((error) => error);
    expect(redirectTarget(thrown)).toBe("/x?a=1;b=2");
    for (const other of [
      new Error("x"),
      { digest: "123" },
      null,
      "NEXT_REDIRECT",
    ])
      expect(redirectTarget(other)).toBeNull();
  });
});

describe("fromActionState", () => {
  it("passes on a refusal in the action's own words, in either of the shapes they come in", async () => {
    expect(
      await fromActionState({ ok: false, error: "Not open." }, "Done."),
    ).toEqual(refused("Not open."));
    expect(await fromActionState({ error: "Not open." }, "Done.")).toEqual(
      refused("Not open."),
    );
  });

  it("says what the tool says when it worked, and nothing the action only echoes", async () => {
    expect(
      await fromActionState({ ok: true, id: "x" } as { ok: true }, "Done."),
    ).toEqual(done("Done."));
    expect(
      await fromActionState({ error: null }, async () =>
        done("Saved.", { id: "x" }),
      ),
    ).toEqual(done("Saved.", { id: "x" }));
  });
});

describe("fromThrowing", () => {
  const throwing = (error: unknown) => async () => {
    throw error;
  };
  const known = { refusals: ["Goal not found"], worked: "Done." };

  it("passes on a refusal the tool named, and what worked", async () => {
    expect(
      await fromThrowing(throwing(new Error("Goal not found")), known),
    ).toEqual(refused("Goal not found"));
    expect(
      await fromThrowing(async () => 3, {
        ...known,
        worked: (n) => done(`Moved ${n}.`),
      }),
    ).toEqual(done("Moved 3."));
  });

  it("does not pass on anything else, however much it reads like one", async () => {
    for (const error of [
      new Error("Goal not found: a private title"),
      new Error("connect ECONNREFUSED"),
      "Goal not found",
    ]) {
      await expect(fromThrowing(throwing(error), known)).rejects.toBe(error);
    }
  });
});

describe("the small helpers", () => {
  it("builds a form as a browser would", () => {
    const form = formOf({
      a: "1",
      on: true,
      off: false,
      gone: undefined,
      none: null,
      ids: ["x", "y"],
      n: 0,
      empty: "",
    });
    expect([...form.entries()]).toEqual([
      ["a", "1"],
      ["on", "on"],
      ["ids", "x"],
      ["ids", "y"],
      ["n", "0"],
      ["empty", ""],
    ]);
  });

  it("knows a day that exists", () => {
    expect(day("When.").safeParse("2028-02-29").success).toBe(true);
    for (const bad of [
      "2026-02-29",
      "2026-02-31",
      "2026-13-01",
      "24.12.2026",
      "",
    ])
      expect(day("When.").safeParse(bad).success).toBe(false);
  });

  it("pages, and says where the next one starts", () => {
    expect(pageOf([1, 2, 3], { limit: 2, offset: 0 })).toEqual({
      items: [1, 2],
      total: 3,
      next_offset: 2,
    });
    expect(pageOf([1, 2, 3], { limit: 2, offset: 2 })).toEqual({
      items: [3],
      total: 3,
      next_offset: null,
    });
    expect(pageOf([1, 2, 3], { limit: 2, offset: 9 })).toEqual({
      items: [],
      total: 3,
      next_offset: null,
    });
  });
});
