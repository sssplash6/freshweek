import { describe, expect, it } from "vitest";
import {
  monthKeys,
  monthView,
  rateOnDay,
  sessionStatus,
  type LiveHoursData,
  type LiveSession,
} from "@/lib/hoursLiveView";
import { HOURS_PAY_FROM, hoursStartFor } from "@/lib/hoursPay";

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

describe("hoursStartFor", () => {
  it("never starts before hourly pay itself", () => {
    expect(HOURS_PAY_FROM).toBe("2026-12-01");
    expect(hoursStartFor([])).toBeNull();
    expect(hoursStartFor([{ effectiveFrom: "2026-11-01" }])).toBe("2026-12-01");
    expect(hoursStartFor([{ effectiveFrom: "2027-02-15" }, { effectiveFrom: "2027-01-10" }])).toBe("2027-01-10");
  });
});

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
    const { lineEnd, runningTotals } = await import("@/lib/hoursLiveView");
    const view = monthView(data(sessions), "2026-12");
    const totals = runningTotals(view);
    expect(totals.slice(0, 4)).toEqual([120_000, 120_000, 180_000, 180_000]);
    expect(totals[30]).toBe(360_000);
    expect(lineEnd(view)).toBe(9);
    // A past month runs to its end; a later one hasn't started.
    expect(lineEnd(monthView(data(sessions, "2027-01-05"), "2026-12"))).toBe(30);
    expect(lineEnd(monthView(data([], "2026-11-30"), "2026-12"))).toBe(-1);
  });
});
