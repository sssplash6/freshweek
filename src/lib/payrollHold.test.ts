import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/email", () => ({
  sendEmail: vi.fn(async () => true),
  sendEmails: vi.fn(async () => true),
}));
// The month held open by hand, set per test: what production names today
// must not decide what these check.
const hold = vi.hoisted(() => ({
  month: null as { year: number; month: number } | null,
}));
vi.mock("@/lib/payrollTypes", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/payrollTypes")>();
  return Object.defineProperty({ ...real }, "PAYROLL_HELD_OPEN", {
    enumerable: true,
    get: () => hold.month,
  });
});

import { prisma } from "@/lib/prisma";
import { sendEmails } from "@/lib/email";
import {
  ensureCurrentPeriod,
  expireLapsedSubmissions,
  filingWindowState,
  heldOpenMonth,
  heldOpenUntil,
  periodBoundsForMonth,
  reconcilePayrollReminders,
  resubmitWindowFor,
} from "@/lib/payroll";
import { makeDepartment, makeUser, seat } from "@/test/payroll";

const OCT = { year: 2026, month: 10 };
const NOV = { year: 2026, month: 11 };
const DEC = { year: 2026, month: 12 };
const JAN = { year: 2027, month: 1 };

/** Set the clock to a Tashkent wall-clock time and return that instant. */
function at(tashkent: string): Date {
  const now = new Date(`${tashkent}+05:00`);
  vi.setSystemTime(now);
  return now;
}

const bounds = (p: { year: number; month: number }) =>
  periodBoundsForMonth(p.year, p.month);
const windowOf = (p: { year: number; month: number }, now: Date) =>
  filingWindowState(bounds(p), now);
async function current(now: Date) {
  const { year, month } = await ensureCurrentPeriod(prisma, now);
  return { year, month };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.mocked(sendEmails).mockClear();
  hold.month = NOV;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a held month ends when the next month's window opens", () => {
  it("holds November until 28 Dec 23:59 Tashkent", async () => {
    for (const t of ["2026-12-02T00:00:00", "2026-12-28T23:59:00", "2026-12-28T23:59:59.999"]) {
      const now = at(t);
      expect(await current(now)).toEqual(NOV);
      expect(heldOpenUntil(NOV, now)).toEqual(bounds(DEC).filingOpensAt);
      expect(heldOpenUntil(DEC, now)).toBeNull();
      expect(windowOf(NOV, now)).toBe("OPEN");
      expect(windowOf(DEC, now)).toBe("BEFORE");
      expect(resubmitWindowFor(now, bounds(NOV))).toEqual({
        deadline: null,
        refileBy: bounds(DEC).filingOpensAt,
        usesGraceDay: false,
      });
    }
  });

  it("moves to December at 29 Dec 00:00 and closes November", async () => {
    const now = at("2026-12-29T00:00:00");
    expect(await current(now)).toEqual(DEC);
    expect(heldOpenMonth(now)).toBeNull();
    expect(heldOpenUntil(NOV, now)).toBeNull();
    expect(windowOf(DEC, now)).toBe("OPEN");
    expect(windowOf(NOV, now)).toBe("CLOSED");
    expect(resubmitWindowFor(now, bounds(NOV)).deadline).not.toBeNull();
    expect(resubmitWindowFor(now, bounds(DEC))).toEqual({
      deadline: bounds(DEC).filingClosesAt,
      refileBy: bounds(DEC).filingClosesAt,
      usesGraceDay: false,
    });
  });

  it("keeps December open through 1 Jan and closes it on 2 Jan", async () => {
    const last = at("2027-01-01T23:59:59");
    expect(await current(last)).toEqual(DEC);
    expect(windowOf(DEC, last)).toBe("OPEN");

    const after = at("2027-01-02T00:00:00");
    expect(windowOf(DEC, after)).toBe("CLOSED");
    expect(windowOf(NOV, after)).toBe("CLOSED");
    expect(await current(after)).toEqual(JAN);
    expect(windowOf(JAN, after)).toBe("BEFORE");
  });

  it("ends a December hold over the year end, on 29 Jan", async () => {
    hold.month = DEC;
    const before = at("2027-01-28T23:59:59");
    expect(await current(before)).toEqual(DEC);
    expect(windowOf(DEC, before)).toBe("OPEN");

    const after = at("2027-01-29T00:00:00");
    expect(await current(after)).toEqual(JAN);
    expect(windowOf(JAN, after)).toBe("OPEN");
    expect(windowOf(DEC, after)).toBe("CLOSED");
  });
});

describe("holds that are not overdue", () => {
  it("opens a month held early, before its own window (October, 28 Oct)", async () => {
    hold.month = OCT;
    const early = at("2026-10-28T12:00:00");
    expect(await current(early)).toEqual(OCT);
    expect(windowOf(OCT, early)).toBe("OPEN");

    const late = at("2026-11-27T23:59:59");
    expect(await current(late)).toEqual(OCT);
    expect(windowOf(OCT, late)).toBe("OPEN");

    const over = at("2026-11-28T00:00:00");
    expect(await current(over)).toEqual(NOV);
    expect(windowOf(OCT, over)).toBe("CLOSED");
  });

  it("opens a hold set for a later month at once", async () => {
    hold.month = JAN;
    const now = at("2026-12-10T12:00:00");
    expect(await current(now)).toEqual(JAN);
    expect(windowOf(JAN, now)).toBe("OPEN");
  });

  it("follows the calendar when nothing is held", async () => {
    hold.month = null;
    const before = at("2026-12-28T23:59:59");
    expect(heldOpenMonth(before)).toBeNull();
    expect(await current(before)).toEqual(DEC);
    expect(windowOf(DEC, before)).toBe("BEFORE");
    expect(windowOf(NOV, before)).toBe("CLOSED");

    const open = at("2026-12-29T00:00:00");
    expect(await current(open)).toEqual(DEC);
    expect(windowOf(DEC, open)).toBe("OPEN");
  });
});

describe("the sweeps", () => {
  it("leaves a declined request with no deadline alone until the hold ends", async () => {
    const user = await makeUser("nora@freshman.academy", "Nora November");
    const period = await ensureCurrentPeriod(prisma, at("2026-12-15T12:00:00"));
    expect(period.month).toBe(11);
    const { id } = await prisma.payrollSubmission.create({
      data: {
        userId: user.id,
        periodId: period.id,
        status: "DECLINED",
        baseSalary: 700,
        netTotal: 700,
        paymentMethod: "CASH_UZBEKISTAN",
        resubmitDeadline: null,
      },
    });
    const read = () =>
      prisma.payrollSubmission.findUniqueOrThrow({
        where: { id },
        include: { events: true },
      });

    await expireLapsedSubmissions(at("2026-12-28T23:59:59"));
    expect(await read()).toMatchObject({ status: "DECLINED", events: [] });

    const now = at("2026-12-29T00:00:00");
    await expireLapsedSubmissions(now);
    await expireLapsedSubmissions(now);
    const after = await read();
    expect(after.status).toBe("EXPIRED");
    expect(after.events).toHaveLength(1);
    expect(after.events[0]).toMatchObject({
      actorId: null,
      fromStatus: "DECLINED",
      toStatus: "EXPIRED",
    });
  });

  it("sends the December reminder once, from 09:00 on 29 Dec", async () => {
    const user = await makeUser("dina@freshman.academy", "Dina December");
    await seat(user.id, (await makeDepartment("Mentoring")).id);
    const notes = () => prisma.notification.findMany({ where: { userId: user.id } });

    for (const t of ["2026-12-28T23:59:59", "2026-12-29T00:00:00", "2026-12-29T08:59:59"]) {
      await reconcilePayrollReminders(at(t));
    }
    expect(await notes()).toHaveLength(0);
    expect(sendEmails).not.toHaveBeenCalled();

    for (const t of ["2026-12-29T09:00:00", "2026-12-29T09:00:01", "2026-12-30T12:00:00"]) {
      await reconcilePayrollReminders(at(t));
    }
    const sent = await notes();
    expect(sent).toHaveLength(1);
    expect(sent[0].message).toContain("Payroll for December 2026 is open");
    expect(sendEmails).toHaveBeenCalledTimes(1);
  });
});
