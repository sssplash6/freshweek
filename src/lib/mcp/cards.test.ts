import { describe, expect, it } from "vitest";

import { cardAmong, hideCards, withoutCards } from "@/lib/mcp/cards";
import { data } from "@/lib/mcp/define";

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
    "Call +998 90 123 45 67, +998 91 765 43 21 or +998 93 111 22 33",
    "4 people, 12 goals, 30 minutes, 45 tasks, 60 posts, 75%",
    "From 2026-12-21 - 2026-12-27, then 2026-12-28 – 2027-01-03",
    "1. 2. 3. 4. 5. 6. 7. 8. 9. 10. 11. 12. 13.",
    "cr12abcdefghijklmnopqrstu",
    "https://zoom.test/j/8600123412341234",
  ])("leaves %s as it is", (text) => {
    expect(withoutCards(text)).toBe(text);
  });
});

describe("the same numbers broken up", () => {
  it.each([
    "8600/1234/1234/1234",
    "860012 3412341234",
    "8 6 0 0 1 2 3 4 1 2 3 4 1 2 3 4",
    "8600\n1234\n1234\n1234",
    "8600 - 1234 - 1234 - 1234",
    "8600\u200b1234\u200b1234\u200b1234",
    "８６００ １２３４ １２３４ １２３４",
    "٨٦٠٠ ١٢٣٤ ١٢٣٤ ١٢٣٤",
    "4111 111 111 111 111",
    "3782 822463 10005",
    "gb82 west 1234 5698 7654 32",
    "GB82-WEST-1234-5698-7654-32",
  ])("hides %j", (number) => {
    expect(withoutCards(`Send it to ${number}, please.`)).toBe(
      `Send it to ${HIDDEN}, please.`,
    );
  });

  it.each(["card=", "#", "pay/", "№", "карта:"])(
    "hides one after %s",
    (before) => {
      expect(withoutCards(`${before}8600123412341234`)).toBe(before + HIDDEN);
    },
  );

  it("looks at each text by itself, so figures side by side are not a card", () => {
    const value = { weeks: [8600, 1234, 1234, 1234], ids: ["8600", "1234"] };
    expect(hideCards(data(value))).toEqual(data(value));
    const hidden = hideCards(
      data({ rows: [{ note: "8600\n1234 1234 1234" }] }),
    );
    expect(hidden).toEqual(data({ rows: [{ note: HIDDEN }] }));
  });

  it("says which argument has one", () => {
    expect(cardAmong({ a: "x", lines: [{ note: "8600123412341234" }] })).toBe(
      "lines",
    );
    expect(cardAmong({ a: "x", n: 8600123412341234, on: true })).toBeNull();
  });
});
