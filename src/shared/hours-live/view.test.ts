// Shared with Freshlog byte for byte — see the header of view.ts.
import { describe, expect, it } from "vitest";
import {
  formatCents,
  formatDollars,
  formatMinutes,
  formatRate,
  LiveHoursUnreadable,
  monthKeys,
  parseLiveHours,
  monthView,
  rateOnDay,
  sessionStatus,
  type LiveHoursData,
  type LiveSession,
} from "@/shared/hours-live/view";

function session(s: Partial<LiveSession> & { id: string; date: string; minutes: number }): LiveSession {
  return {
    centsPerHour: 2000,
    student: "Student",
    program: "SAT",
    noShow: false,
    extra: false,
    disputed: false,
    status: "open",
    ...s,
  };
}

function data(sessions: LiveSession[], today = "2026-12-10"): LiveHoursData {
  return {
    generatedAt: "2026-12-10T05:00:00.000Z",
    today,
    startsOn: "2026-12-01",
    rates: [{ effectiveFrom: "2026-12-01", centsPerHour: 2000 }],
    sessions,
    next: null,
  };
}

describe("monthKeys", () => {
  it("runs month by month across a year end, inclusive", () => {
    expect(monthKeys("2026-12-01", "2027-02-03")).toEqual(["2026-12", "2027-01", "2027-02"]);
    expect(monthKeys("2026-12-15", "2026-12-15")).toEqual(["2026-12"]);
    expect(monthKeys("2027-01-01", "2026-12-31")).toEqual([]);
  });
});

describe("rateOnDay", () => {
  const rates = [
    { effectiveFrom: "2026-12-01", centsPerHour: 2000 },
    { effectiveFrom: "2026-12-15", centsPerHour: 2500 },
    { effectiveFrom: "2026-12-15", centsPerHour: 2600 }, // a same-day correction
  ];
  it("takes the latest start on or before the day; the later row wins a tie", () => {
    expect(rateOnDay(rates, "2026-11-30")).toBeNull();
    expect(rateOnDay(rates, "2026-12-14")).toBe(2000);
    expect(rateOnDay(rates, "2026-12-15")).toBe(2600);
  });
});

describe("sessionStatus", () => {
  const s = { id: "a", date: "2026-12-02", minutes: 60 };
  const none = new Set<string>();
  it("open until a live request holds all its minutes", () => {
    expect(sessionStatus(s, [], none)).toBe("open");
    // Raised from 45 to 60 after it was filed: the extra 15 are still open.
    expect(sessionStatus(s, [{ sessionId: "a", minutes: 45, paid: true }], none)).toBe("open");
  });
  it("filed, then paid", () => {
    expect(sessionStatus(s, [{ sessionId: "a", minutes: 60, paid: false }], none)).toBe("filed");
    expect(sessionStatus(s, [{ sessionId: "a", minutes: 60, paid: true }], none)).toBe("paid");
    expect(
      sessionStatus(s, [
        { sessionId: "a", minutes: 60, paid: true },
        { sessionId: "b", minutes: 30, paid: false },
      ], none),
    ).toBe("paid");
  });
  it("typed in a month filed by hand, unless it was billed anyway", () => {
    const typed = new Set(["2026-12"]);
    expect(sessionStatus(s, [], typed)).toBe("typed");
    expect(sessionStatus(s, [{ sessionId: "a", minutes: 60, paid: false }], typed)).toBe("filed");
  });
});

describe("monthView", () => {
  it("prices every day exactly and splits the month by status", () => {
    const view = monthView(
      data([
        session({ id: "a", date: "2026-12-02", minutes: 60, status: "paid" }),
        session({ id: "b", date: "2026-12-02", minutes: 7, status: "filed" }),
        session({ id: "c", date: "2026-12-16", minutes: 90, centsPerHour: 2500, status: "open" }),
        session({ id: "t", date: "2026-12-20", minutes: 30, status: "typed" }),
        session({ id: "jan", date: "2027-01-03", minutes: 60 }),
      ]),
      "2026-12",
    );
    expect(view.days).toHaveLength(31);
    expect(view.minutes).toBe(157);
    // $20 + $2.333… + $37.50 = $59.833…, in minute-cents (no rounding yet).
    expect(view.minuteCents).toBe(60 * 2000 + 7 * 2000 + 90 * 2500);
    expect(view.byStatus).toEqual({ paid: 120_000, filed: 14_000, open: 225_000 });
    expect(view.sessionCount).toBe(3);
    expect(view.rates).toEqual([2000, 2500]);

    const d2 = view.days[1];
    expect(d2).toMatchObject({ date: "2026-12-02", minutes: 67, today: false, future: false });
    expect(d2.sessions.map((s) => s.id)).toEqual(["a", "b"]);
    // A typed session is listed on its day but counts for nothing.
    expect(view.days[19]).toMatchObject({ minutes: 0, minuteCents: 0 });
    expect(view.days[19].sessions).toHaveLength(1);
    expect(view.days[9]).toMatchObject({ today: true });
    expect(view.days[10]).toMatchObject({ future: true });
  });

  it("counts a missed session apart: in no hours, no money, no status", () => {
    const sessions = [
      session({ id: "a", date: "2026-12-02", minutes: 60, status: "open" }),
      session({ id: "m1", date: "2026-12-02", minutes: 45, centsPerHour: 0, noShow: true, status: "missed" }),
      session({ id: "m2", date: "2026-12-05", minutes: 30, centsPerHour: 0, noShow: true, status: "missed" }),
    ];
    const view = monthView(data(sessions), "2026-12");
    const paidOnly = monthView(data(sessions.slice(0, 1)), "2026-12");
    // Every figure of hours and money is what it would be without them.
    expect(view.minutes).toBe(60);
    expect(view.minuteCents).toBe(paidOnly.minuteCents);
    expect(view.byStatus).toEqual(paidOnly.byStatus);
    expect(view.sessionCount).toBe(1);
    expect(view.rates).toEqual([2000]);
    // And they are counted on their own.
    expect(view.missedCount).toBe(2);
    expect(view.missedMinutes).toBe(75);
    expect(view.days[1]).toMatchObject({ minutes: 60, minuteCents: 120_000, missedMinutes: 45 });
    expect(view.days[1].sessions.map((s) => s.id)).toEqual(["a", "m1"]);
    // A day with only a missed session earned nothing.
    expect(view.days[4]).toMatchObject({ minutes: 0, minuteCents: 0, missedMinutes: 30 });
    expect(paidOnly.missedCount).toBe(0);
    expect(paidOnly.missedMinutes).toBe(0);
  });

  it("knows the days before a mid-month start", () => {
    const d = { ...data([]), startsOn: "2026-12-15" };
    const view = monthView(d, "2026-12");
    expect(view.days[13]).toMatchObject({ beforeStart: true });
    expect(view.days[14]).toMatchObject({ beforeStart: false });
  });
});

describe("the month's line", () => {
  const sessions = [
    session({ id: "a", date: "2026-12-01", minutes: 60 }),
    session({ id: "b", date: "2026-12-03", minutes: 30 }),
    session({ id: "c", date: "2026-12-10", minutes: 90 }),
  ];

  it("runs a total day by day and stops at today", async () => {
    const { lineEnd, runningTotals } = await import("@/shared/hours-live/view");
    const view = monthView(data(sessions), "2026-12");
    const totals = runningTotals(view);
    expect(totals.slice(0, 4)).toEqual([120_000, 120_000, 180_000, 180_000]);
    expect(totals[30]).toBe(360_000);
    expect(lineEnd(view)).toBe(9);
    // A past month runs to its end; a later one hasn't started.
    expect(lineEnd(monthView(data(sessions, "2027-01-05"), "2026-12"))).toBe(30);
    expect(lineEnd(monthView(data([], "2026-11-30"), "2026-12"))).toBe(-1);
  });

  it("does not move for a missed session", async () => {
    const { lineEnd, runningTotals } = await import("@/shared/hours-live/view");
    const missed = session({ id: "m", date: "2026-12-12", minutes: 90, centsPerHour: 0, noShow: true, status: "missed" });
    const view = monthView(data([...sessions, missed]), "2026-12");
    expect(runningTotals(view)).toEqual(runningTotals(monthView(data(sessions), "2026-12")));
    // Logged past today, but it earned nothing, so the line still ends today.
    expect(lineEnd(view)).toBe(9);
  });
});

describe("how the card writes figures", () => {
  it("money to the cent and in dollars, time, and rates", () => {
    expect(formatCents(36250)).toBe("$362.50");
    expect(formatCents(291.6667)).toBe("$2.92");
    expect(formatCents(-500)).toBe("−$5.00");
    expect(formatCents(123456)).toBe("$1,234.56");
    expect(formatDollars(1363)).toBe("$1,363");
    expect(formatDollars(-20)).toBe("−$20");
    expect(formatMinutes(45)).toBe("45 min");
    expect(formatMinutes(780)).toBe("13 h");
    expect(formatMinutes(125)).toBe("2 h 05 min");
    expect(formatRate(2500)).toBe("$25/h");
    expect(formatRate(2250)).toBe("$22.50/h");
  });
});

describe("parseLiveHours", () => {
  const ok = {
    state: "ok",
    data: {
      ...data([session({ id: "a", date: "2026-12-02", minutes: 60, status: "filed" })]),
      next: { salary: 20, minutes: 60 },
    },
  };

  it("reads every state", () => {
    expect(parseLiveHours({ state: "none" })).toEqual({ state: "none" });
    expect(parseLiveHours({ state: "blocked", message: "Ask finance." })).toEqual({ state: "blocked", message: "Ask finance." });
    expect(parseLiveHours({ state: "unavailable", message: "Down." })).toEqual({ state: "unavailable", message: "Down." });
    expect(parseLiveHours(JSON.parse(JSON.stringify(ok)))).toEqual(ok);
    expect(parseLiveHours({ ...ok, data: { ...ok.data, next: null } })).toMatchObject({ data: { next: null } });
  });

  it("reads a missed session, which has no rate", () => {
    const missed = session({ id: "m", date: "2026-12-03", minutes: 45, centsPerHour: 0, noShow: true, status: "missed" });
    const withMissed = { ...ok, data: { ...ok.data, sessions: [...ok.data.sessions, missed] } };
    expect(parseLiveHours(JSON.parse(JSON.stringify(withMissed)))).toEqual(withMissed);
  });

  it("refuses anything malformed rather than showing it", () => {
    const broken: [string, (d: Record<string, unknown>) => void][] = [
      ["state", (r) => (r.state = "maybe")],
      ["a session status", (r) => ((r.data as { sessions: { status: string }[] }).sessions[0].status = "lost")],
      ["minutes", (r) => ((r.data as { sessions: { minutes: number }[] }).sessions[0].minutes = 0)],
      ["a fractional rate", (r) => ((r.data as { sessions: { centsPerHour: number }[] }).sessions[0].centsPerHour = 20.5)],
      ["a day", (r) => ((r.data as { today: string }).today = "10/12/2026")],
      ["sessions", (r) => ((r.data as { sessions: unknown }).sessions = "a")],
    ];
    for (const [what, breakIt] of broken) {
      const r = JSON.parse(JSON.stringify(ok));
      breakIt(r);
      expect(() => parseLiveHours(r), what).toThrow(LiveHoursUnreadable);
    }
    expect(() => parseLiveHours(null)).toThrow(LiveHoursUnreadable);
  });
});
