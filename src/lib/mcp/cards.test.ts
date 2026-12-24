import { describe, expect, it } from "vitest";

import { withoutCards } from "@/lib/mcp/cards";

const HIDDEN = "[number hidden]";

describe("card and account numbers in ordinary text", () => {
  // Numbers of the right shape that belong to nobody.
  it.each([
    "8600 0000 0000 0000",
    "8600000000000000",
    "8600-0000-0000-0000",
    "9860\u00a00000\u00a00000\u00a00000",
    "9860 – 0000 – 0000 – 0000",
    "4000 0000 0000 0000 123",
    "20208000000000000001",
    "2020 8000 0000 0000 0001",
    "GB82 WEST 1234 5698 7654 32",
    "GB82WEST12345698765432",
  ])("hides %s", (number) => {
    expect(withoutCards(`Send it to ${number}, please.`)).toBe(
      `Send it to ${HIDDEN}, please.`,
    );
    // As it is in an answer: JSON, where a line break is a backslash and an n.
    for (const [before, after] of [
      ["", ""],
      ["Карта:\n", "\nАли"],
      ["Карта", " (Ali)"],
      ["1.\t", "."],
    ])
      expect(
        withoutCards(JSON.stringify({ note: before + number + after })),
      ).toBe(JSON.stringify({ note: before + HIDDEN + after }));
  });

  it.each([
    "2026-12-24T12:35:10.869Z to 2026-12-31",
    "+998 90 123 45 67",
    "1,250,000 and 4500 5000 5500",
    "cmf0a1b2c0000000000000000",
    "0b7e1c52-1234-4123-8123-123456789012",
    "0b7e1234-1234-4123-8123-abcdef789012",
    "https://drive.test/file/d/1234567890123456/view?id=1234567890123456",
    "https://zoom.test/j/12345678901?pwd=8600000000000000",
    "Room AB12 CDEF 3456 7890",
    '{"ids":[1,2,3],"total":4000000000}',
    "2024 2025\n2026 2027",
  ])("leaves %s as it is", (text) => {
    expect(withoutCards(text)).toBe(text);
  });
});
