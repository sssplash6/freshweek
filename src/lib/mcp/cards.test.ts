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
    // Accounts here, grouped the way people do.
    "20208 000 900123456 001",
    "20208-000-900123456-001",
    "20208.000.900123456.001",
    "20208000 900123456001",
    "2020 80009001 23456001",
    "22618 840 9 00123456 001",
    "22618-840-9-00123456-001",
    "22618840 900123456001",
    "12501 978 5 00000001 001",
    // SWIFT codes of banks here.
    "NBFAUZ2X",
    "KAPIUZ22",
    "ASBKUZ22XXX",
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
    "https://drive.test/x8600123412341234y",
    "c86001234123412341a2b3c4d",
    "ab1_8600123412341234",
    "1000+2000+3000+4000 is 10000",
    "1000=2000=3000=4000",
    // Twenty digits side by side that are no account.
    "Paid 10 000 000, 12 000 000 and 5 000",
    "Salaries 12345000, 84012345 and 6789",
    "10000000 12000000 5000",
    "99890 000 12 34 901 234 567",
    "Grow from 12500000 to 84012345 by 2027",
    "1 2 3 4 5 8 4 0 1 2 3 4 5 6 7 8 9 1 2 3",
    // Words with the shape of a SWIFT code.
    "MEETINGS, DEADLINE, TRAINING and FRESHMAN",
    "Swift training and a swift DEADLINE",
    "ROOMBA12 and WEBINAR1 in TASHUZ26",
    "Our Swift code training is on MONDAYS1",
    "swiftly: ANSWERED",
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
    "8600+1234+5678+9012",
    "8600=1234=5678=9012",
    "8600~1234~5678~9012",
    "20208/000/900123456/001",
    "20208\n000\n900123456\n001",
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

  it.each([
    ["UZCARD8600123412341234", `UZCARD${HIDDEN}`],
    ["8600123412341234USD", `${HIDDEN}USD`],
    ["8600123412341234_ali", `${HIDDEN}_ali`],
    ["VISA4111111111111111", `VISA${HIDDEN}`],
    ["Humo9860 1234 1234 1234 Ali", `Humo${HIDDEN} Ali`],
    ["20208000900123456001-account", `${HIDDEN}-account`],
    ["acc22618840900123456001", `acc${HIDDEN}`],
  ])("hides the number in %s though letters touch it", (text, left) => {
    expect(withoutCards(text)).toBe(left);
    expect(cardAmong({ note: text })).toBe("note");
  });

  it.each([
    "Compare admissions for 2022, 2023, 2024, 2025, 2026",
    "2020-2021, 2021-2022, 2022-2023",
    "2022/2023, 2023/2024, 2024/2025",
    "2022\n2023\n2024\n2025\n2026",
    "2022: 1500, 2023: 1800, 2024: 2100",
    "2021: 5000, 2022: 6000, 2023: 7000",
  ])("leaves the years in %j", (text) => {
    expect(withoutCards(text)).toBe(text);
    expect(cardAmong({ title: text })).toBeNull();
  });

  // Nobody else is served while it runs, and a meeting's notes may be this long.
  const LONG = 200_000;
  const filled = (text: string) =>
    text.repeat(Math.ceil(LONG / text.length)).slice(0, LONG);
  it.each([
    ["the word swift", filled("swift ")],
    ["swift and then spaces", `swift${filled(" ")}`],
    ["swift in one word", filled("swift")],
    ["one run of letters before a card", `${filled("a")}8600/1234/5678/9012`],
    ["one run of letters after a card", `8600/1234/5678/9012${filled("a")}`],
    ["cards and letters", filled("8600/1234/5678/9012a ")],
    ["dates", filled("2026-10-11 ")],
    ["single digits", filled("1 ")],
    ["fours", filled("1234 ")],
    ["one run of digits", filled("7")],
    ["what begins like an IBAN", filled("GB82 WEST 1234 ")],
  ])("reads %s, and a lot of it, quickly", (_, text) => {
    const from = performance.now();
    withoutCards(text);
    expect(performance.now() - from).toBeLessThan(3_000);
  });

  it.each([
    "SWIFT: CHASUS33",
    "swift code DEUTDEFF",
    "BIC/SWIFT - BOFAUS3NXXX",
    "Swift chasus33",
    "СВИФТ: SABRRUMM",
    "SWIFT is HSBCHKHH",
  ])("hides the code in %s", (text) => {
    expect(withoutCards(text)).toMatch(/^[^[]*\[number hidden\]$/);
  });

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
