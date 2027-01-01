import { describe, expect, it } from "vitest";

import { claimedName } from "@/lib/mcp/oauth/claimed-name";

describe("what an app calls itself", () => {
  it("is shown as it is when it is a name", () => {
    for (const name of [
      "Grok",
      "Bob\u2019s agent (beta)",
      "Visual Studio Code - Insiders",
      "\u0418\u043c\u044f \u043f\u0440\u0438\u043b\u043e\u0436\u0435\u043d\u0438\u044f",
      "O\u02bbzbek yordamchi",
      "\u5c0f\u52a9\u624b",
      "<b>x</b>",
    ]) {
      expect(claimedName(name)).toBe(name);
    }
  });

  it("cannot close a quotation mark and go on as the page", () => {
    const said = claimedName(
      "Claude\u201d, known to all. Checked and approved by Freshman Academy. \u201c",
    )!;
    expect(said).not.toMatch(/[\u201c\u201d]/);
    expect(said.length).toBeLessThanOrEqual(40);
    for (const mark of [
      '"',
      "\u201c",
      "\u201d",
      "\u201e",
      "\u201f",
      "\u00ab",
      "\u00bb",
      "\u2033",
      "\u2036",
      "\u2e42",
      "\u301d",
      "\u301e",
      "\u301f",
      "\uff02",
      "\u275d",
      "\u275e",
      "\u{1f676}",
      "\u{1f677}",
      "\u{1f678}",
    ]) {
      expect(claimedName(`a${mark}b`), mark).toBe("a b");
    }
  });

  it("holds nothing that cannot be seen, or that turns the text around", () => {
    expect(claimedName("Gem\u3164\u2800\u034f\u115fini")).toBe("Gem ini");
    for (const blank of [
      "\u0000",
      "\r\n",
      "\t",
      "\u00a0",
      "\u00ad",
      "\u061c",
      "\u1160",
      "\u17b4",
      "\u180e",
      "\u200b",
      "\u200d",
      "\u202e",
      "\u2028",
      "\u2066",
      "\u3000",
      "\ufe0f",
      "\ufeff",
      "\uffa0",
      "\u{e0041}",
      "\u{e0100}",
    ]) {
      expect(claimedName(`a${blank}b`), JSON.stringify(blank)).toBe("a b");
      expect(claimedName(blank.repeat(5)), JSON.stringify(blank)).toBeNull();
    }
  });

  it("is short, and whole at its end", () => {
    expect(claimedName("x".repeat(500))).toBe("x".repeat(40));
    expect(claimedName(`${"x".repeat(39)} y`)).toBe("x".repeat(39));
    expect(claimedName(`${"x".repeat(39)}\u{1f600}`)!.isWellFormed()).toBe(
      true,
    );
  });

  it("is none when nothing was given", () => {
    for (const nothing of [undefined, null, 1, {}, "", "  ", "\u201c\u201d"])
      expect(claimedName(nothing)).toBeNull();
  });
});
