import { describe, expect, it } from "vitest";
import type { PayableSession } from "@/lib/freshlog/contract";
import {
  billHours,
  dollarsFromMinuteCents,
  formatCents,
  formatMinutes,
  hoursDrift,
  HOURS_PAY_FROM,
  hoursStartFor,
  lineCents,
  roundingCents,
  type BilledLine,
  type HoursLine,
} from "@/lib/hoursPay";

function session(id: string, minutes: number, centsPerHour = 2000, date = "2026-12-02"): PayableSession {
  return {
    id,
    date,
    loggedAt: `${date}T10:00:00.000Z`,
    minutes,
    centsPerHour,
    student: `Student ${id}`,
    program: "SAT",
    noShow: false,
    extra: false,
    disputed: false,
  };
}

const asBilled = (lines: HoursLine[]): BilledLine[] =>
  lines.map((line) => {
    const rest: Partial<HoursLine> = { ...line };
    delete rest.kind;
    return rest as BilledLine;
  });

describe("dollarsFromMinuteCents", () => {
  it("rounds half up, once", () => {
    expect(dollarsFromMinuteCents(0)).toBe(0);
    expect(dollarsFromMinuteCents(2999)).toBe(0); // 49.98¢
    expect(dollarsFromMinuteCents(3000)).toBe(1); // exactly 50¢
    expect(dollarsFromMinuteCents(6000)).toBe(1);
    expect(dollarsFromMinuteCents(8999)).toBe(1);
    expect(dollarsFromMinuteCents(9000)).toBe(2);
  });
  it("rounds a negative total to the opposite of the positive one", () => {
    expect(dollarsFromMinuteCents(-3000)).toBe(-1);
    expect(dollarsFromMinuteCents(-2999)).toBe(-0);
    expect(dollarsFromMinuteCents(-9000)).toBe(-2);
  });
  it("refuses a total it can't hold exactly", () => {
    expect(() => dollarsFromMinuteCents(0.5)).toThrow();
    expect(() => dollarsFromMinuteCents(Number.MAX_SAFE_INTEGER + 2)).toThrow();
  });
});

describe("billHours", () => {
  it("bills new sessions at their own rate", () => {
    const bill = billHours([session("a", 60, 2000), session("b", 90, 2500, "2026-12-16")], []);
    expect(bill.lines.map((l) => [l.sessionId, l.minutes, l.centsPerHour, l.kind])).toEqual([
      ["a", 60, 2000, "NEW"],
      ["b", 90, 2500, "NEW"],
    ]);
    // $20 + $37.50 = $57.50 → $58
    expect(bill.minuteCents).toBe(60 * 2000 + 90 * 2500);
    expect(bill.minuteCents / 60).toBe(5750);
    expect(bill.salary).toBe(58);
    expect(roundingCents(bill)).toBe(50);
    expect(bill.minutes).toBe(150);
  });

  it("sums fractional cents exactly before rounding", () => {
    // 7 min at $25/h is 291⅔¢; three of them are exactly $8.75.
    const bill = billHours(
      [session("a", 7, 2500), session("b", 7, 2500), session("c", 7, 2500)],
      [],
    );
    expect(bill.minuteCents / 60).toBe(875);
    expect(bill.salary).toBe(9);
    expect(lineCents(bill.lines[0])).toBeCloseTo(291.6667, 3);
  });

  it("bills nothing twice", () => {
    const first = billHours([session("a", 60)], []);
    const second = billHours([session("a", 60)], asBilled(first.lines));
    expect(second.lines).toEqual([]);
    expect(second.salary).toBe(0);
  });

  it("bills only the extra minutes when a session grows", () => {
    const first = billHours([session("a", 60)], []);
    const second = billHours([session("a", 90)], asBilled(first.lines));
    expect(second.lines).toMatchObject([{ sessionId: "a", minutes: 30, kind: "MORE" }]);
  });

  it("reverses minutes when a session shrinks", () => {
    const first = billHours([session("a", 60)], []);
    const second = billHours([session("a", 45)], asBilled(first.lines));
    expect(second.lines).toMatchObject([{ sessionId: "a", minutes: -15, centsPerHour: 2000, kind: "LESS" }]);
    expect(second.salary).toBe(-5);
  });

  it("reverses the whole session when Freshlog no longer lists it, labelled from the copy", () => {
    const first = billHours([session("a", 60)], []);
    const second = billHours([], asBilled(first.lines));
    expect(second.lines).toMatchObject([
      { sessionId: "a", minutes: -60, kind: "REMOVED", student: "Student a", sessionDate: "2026-12-02" },
    ]);
  });

  it("re-prices a session whose rate changed after billing", () => {
    const first = billHours([session("a", 60, 2000)], []);
    const second = billHours([session("a", 60, 2500)], asBilled(first.lines));
    expect(second.lines.map((l) => [l.minutes, l.centsPerHour, l.kind])).toEqual([
      [-60, 2000, "REPRICE"],
      [60, 2500, "REPRICE"],
    ]);
    expect(second.minuteCents / 60).toBe(500); // +$5
  });

  it("re-prices and resizes in one go", () => {
    const first = billHours([session("a", 60, 2000)], []);
    const second = billHours([session("a", 30, 2500)], asBilled(first.lines));
    const all = [...asBilled(first.lines), ...asBilled(second.lines)];
    expect(all.reduce((s, l) => s + l.minutes * l.centsPerHour, 0)).toBe(30 * 2500);
  });

  it("reads a reversal's own rate when reversing again", () => {
    // Billed 60 at $20, repriced to $25, then removed: only the $25 is held.
    const one = billHours([session("a", 60, 2000)], []);
    const two = billHours([session("a", 60, 2500)], asBilled(one.lines));
    const held = [...asBilled(one.lines), ...asBilled(two.lines)];
    const three = billHours([], held);
    expect(three.lines.map((l) => [l.minutes, l.centsPerHour])).toEqual([[-60, 2500]]);
  });

  it("ignores lines for sessions it isn't asked about only if they net to nothing new", () => {
    // A session of another mentor's, held at its full length, is absent from
    // this mentor's list — so the caller must never pass it. This pins what
    // would happen: it would be reversed. lib/hoursBilling.ts scopes the read.
    const other = billHours([session("x", 60)], []);
    expect(billHours([], asBilled(other.lines)).lines[0].minutes).toBe(-60);
  });

  it("refuses bad input from Freshlog", () => {
    expect(() => billHours([session("a", 60), session("a", 30)], [])).toThrow(/twice/);
    expect(() => billHours([session("a", 0)], [])).toThrow(/length/);
    expect(() => billHours([session("a", 1.5)], [])).toThrow(/length/);
    expect(() => billHours([session("a", 60, -1)], [])).toThrow(/rate/);
  });

  it("refuses an inconsistent history rather than guessing", () => {
    const bad: BilledLine = { ...asBilled(billHours([session("a", 60)], []).lines)[0], minutes: -30 };
    expect(() => billHours([session("a", 60)], [bad])).toThrow(/inconsistent/);
  });

  it("sorts lines by day, then session", () => {
    const bill = billHours(
      [session("b", 30, 2000, "2026-12-05"), session("a", 30, 2000, "2026-12-05"), session("c", 30, 2000, "2026-12-01")],
      [],
    );
    expect(bill.lines.map((l) => l.sessionId)).toEqual(["c", "a", "b"]);
  });

  it("bills a rate of zero as zero", () => {
    const bill = billHours([session("a", 60, 0)], []);
    expect(bill.lines).toHaveLength(1);
    expect(bill.salary).toBe(0);
  });
});

describe("billHours over random histories", () => {
  // A tiny deterministic PRNG so a failure reproduces from its seed.
  function rng(seed: number) {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }

  type Req = { lines: BilledLine[]; status: "LIVE" | "EXPIRED" | "PAID" };

  it("never bills a session for more than it has, and settles to hours × rate", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const rand = rng(seed);
      const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
      const freshlog = new Map<string, PayableSession>();
      const requests: Req[] = [];
      let nextId = 0;
      const live = () => requests.filter((r) => r.status !== "EXPIRED").flatMap((r) => r.lines);

      for (let step = 0; step < 60; step++) {
        const op = rand();
        if (op < 0.3) {
          const id = `s${nextId++}`;
          freshlog.set(id, session(id, 5 + Math.floor(rand() * 180), pick([0, 1500, 2000, 2500, 3333])));
        } else if (op < 0.4 && freshlog.size) {
          const s = pick([...freshlog.values()]);
          freshlog.set(s.id, { ...s, minutes: 1 + Math.floor(rand() * 200) });
        } else if (op < 0.47 && freshlog.size) {
          freshlog.delete(pick([...freshlog.keys()])); // void or delete
        } else if (op < 0.5 && freshlog.size) {
          const s = pick([...freshlog.values()]);
          freshlog.set(s.id, { ...s, centsPerHour: pick([1500, 2000, 2600]) }); // rate typo fixed
        } else if (op < 0.75) {
          // FreshWeek allows one unpaid request at a time (IN_FLIGHT_STATUSES):
          // a new one is filed only once the last is paid or expired.
          if (requests.some((r) => r.status === "LIVE")) continue;
          const bill = billHours([...freshlog.values()], live());
          requests.push({ lines: asBilled(bill.lines), status: "LIVE" });
          // Billing again at once bills nothing.
          expect(billHours([...freshlog.values()], live()).lines).toEqual([]);
        } else if (op < 0.85) {
          const r = requests.find((x) => x.status === "LIVE");
          if (r) r.status = "EXPIRED"; // declined and lapsed
        } else {
          const r = requests.find((x) => x.status === "LIVE");
          if (r) r.status = "PAID";
        }

        // Invariant: no session ever holds a negative balance at any rate.
        const byRate = new Map<string, number>();
        for (const l of live()) {
          const key = `${l.sessionId}@${l.centsPerHour}`;
          byRate.set(key, (byRate.get(key) ?? 0) + l.minutes);
        }
        for (const [key, minutes] of byRate) {
          if (minutes < 0) throw new Error(`seed ${seed}: ${key} held ${minutes}`);
        }
      }

      // Final filing: afterwards every session is held exactly, at its rate.
      for (const r of requests) if (r.status === "LIVE") r.status = "PAID";
      const bill = billHours([...freshlog.values()], live());
      requests.push({ lines: asBilled(bill.lines), status: "LIVE" });
      const heldMinutes = new Map<string, number>();
      let heldMinuteCents = 0;
      for (const l of live()) {
        heldMinutes.set(l.sessionId, (heldMinutes.get(l.sessionId) ?? 0) + l.minutes);
        heldMinuteCents += l.minutes * l.centsPerHour;
      }
      let owedMinuteCents = 0;
      for (const s of freshlog.values()) {
        expect(heldMinutes.get(s.id) ?? 0, `seed ${seed} ${s.id}`).toBe(s.minutes);
        owedMinuteCents += s.minutes * s.centsPerHour;
      }
      for (const [id, minutes] of heldMinutes) {
        if (!freshlog.has(id)) expect(minutes, `seed ${seed} ${id}`).toBe(0);
      }
      expect(heldMinuteCents, `seed ${seed}`).toBe(owedMinuteCents);
      // And nothing is left to drift at pay time.
      expect(hoursDrift(bill.lines, [...freshlog.values()], live())).toEqual([]);
    }
  });
});

describe("hoursDrift", () => {
  it("passes when Freshlog still shows what was billed", () => {
    const bill = billHours([session("a", 60)], []);
    expect(hoursDrift(bill.lines, [session("a", 60)], asBilled(bill.lines))).toEqual([]);
    // Growing after filing is fine: the extra is billed next time.
    expect(hoursDrift(bill.lines, [session("a", 90)], asBilled(bill.lines))).toEqual([]);
  });

  it("refuses when a billed session shrank, vanished, or changed rate", () => {
    const bill = billHours([session("a", 60)], []);
    expect(hoursDrift(bill.lines, [session("a", 30)], asBilled(bill.lines))[0]).toMatch(/30 min.*60 min were billed/);
    expect(hoursDrift(bill.lines, [], asBilled(bill.lines))[0]).toMatch(/no longer shows/);
    expect(hoursDrift(bill.lines, [session("a", 60, 2500)], asBilled(bill.lines))[0]).toMatch(/rate/);
  });

  it("says a billed session is now missed, which isn't paid", () => {
    const bill = billHours([session("a", 60)], []);
    // Freshlog moved "a" out of the payable sessions and into its missed list.
    const [reason, ...rest] = hoursDrift(bill.lines, [], asBilled(bill.lines), new Set(["a"]));
    expect(reason).toMatch(/missed by the student.*aren't paid for now/);
    expect(rest).toEqual([]);
    // And the next bill takes the whole hour back.
    const next = billHours([], asBilled(bill.lines));
    expect(next.lines.map((l) => [l.sessionId, l.minutes, l.kind])).toEqual([["a", -60, "REMOVED"]]);
    expect(next.salary).toBe(-20);
  });

  it("does not refuse a request whose line is itself the reversal", () => {
    const one = billHours([session("a", 60)], []);
    const two = billHours([], asBilled(one.lines));
    expect(hoursDrift(two.lines, [], [...asBilled(one.lines), ...asBilled(two.lines)])).toEqual([]);
  });
});

describe("formatting", () => {
  it("formats minutes and cents", () => {
    expect(formatMinutes(45)).toBe("45 min");
    expect(formatMinutes(125)).toBe("2 h 05 min");
    expect(formatMinutes(120)).toBe("2 h");
    expect(formatMinutes(-90)).toBe("−1 h 30 min");
    expect(formatCents(291.6667)).toBe("$2.92");
    expect(formatCents(-500)).toBe("−$5.00");
    expect(formatCents(123456)).toBe("$1,234.56");
  });
});

describe("hoursStartFor", () => {
  it("never starts before hourly pay itself", () => {
    expect(HOURS_PAY_FROM).toBe("2026-12-01");
    expect(hoursStartFor([])).toBeNull();
    expect(hoursStartFor([{ effectiveFrom: "2026-11-01" }])).toBe("2026-12-01");
    expect(hoursStartFor([{ effectiveFrom: "2027-02-15" }, { effectiveFrom: "2027-01-10" }])).toBe("2027-01-10");
  });
});
