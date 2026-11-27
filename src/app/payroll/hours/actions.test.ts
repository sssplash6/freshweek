import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/email", () => ({ sendEmail: vi.fn(async () => {}), sendEmails: vi.fn(async () => {}) }));

import { prisma } from "@/lib/prisma";
import { linkFreshlogEmail } from "@/app/payroll/hours/actions";
import { makeUser, signInAs } from "@/test/payroll";

beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe("linkFreshlogEmail", () => {
  it("is finance's alone", async () => {
    const mentor = await makeUser("m@freshman.academy", "M");
    await signInAs(mentor);
    await expect(linkFreshlogEmail(mentor.id, "m@gmail.com")).rejects.toThrow(/Not authorized/);
  });

  it("links, clears, and refuses a taken or malformed email", async () => {
    const finance = await makeUser("valera@freshman.academy", "Valera");
    const mentor = await makeUser("m@freshman.academy", "M");
    const other = await makeUser("o@freshman.academy", "O");
    await signInAs(finance);
    expect(await linkFreshlogEmail(mentor.id, " M.Personal@Gmail.com ")).toEqual({ ok: true });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: mentor.id } })).freshlogEmail).toBe("m.personal@gmail.com");
    expect(await linkFreshlogEmail(other.id, "m.personal@gmail.com")).toMatchObject({ ok: false });
    expect(await linkFreshlogEmail(other.id, "m@freshman.academy")).toMatchObject({ ok: false });
    expect(await linkFreshlogEmail(other.id, "nope")).toMatchObject({ ok: false });
    expect(await linkFreshlogEmail(mentor.id, "")).toEqual({ ok: true });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: mentor.id } })).freshlogEmail).toBeNull();
  });

  it("won't clear a link when the sign-in email is linked to someone else", async () => {
    const finance = await makeUser("valera@freshman.academy", "Valera");
    const mentor = await makeUser("m@freshman.academy", "M");
    const other = await makeUser("o@freshman.academy", "O");
    await signInAs(finance);
    expect(await linkFreshlogEmail(mentor.id, "m@gmail.com")).toEqual({ ok: true });
    // Linking refuses this now, but it may predate that rule or the account.
    await prisma.user.update({ where: { id: other.id }, data: { freshlogEmail: "m@freshman.academy" } });
    expect(await linkFreshlogEmail(mentor.id, "")).toMatchObject({ ok: false, error: expect.stringMatching(/sign-in email/) });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: mentor.id } })).freshlogEmail).toBe("m@gmail.com");
  });

  it("refuses to move someone already paid by the hour", async () => {
    const finance = await makeUser("valera@freshman.academy", "Valera");
    const mentor = await makeUser("m@freshman.academy", "M");
    const period = await prisma.payrollPeriod.create({
      data: {
        year: 2026, month: 12,
        startsAt: new Date("2026-11-30T19:00:00Z"), endsAt: new Date("2026-12-31T19:00:00Z"),
        filingOpensAt: new Date("2026-12-28T19:00:00Z"), filingClosesAt: new Date("2027-01-01T18:59:59Z"),
        remindAt: new Date("2026-12-29T04:00:00Z"),
      },
    });
    await prisma.payrollSubmission.create({
      data: { userId: mentor.id, periodId: period.id, baseSalary: 20, netTotal: 20, paymentMethod: "CASH_UZBEKISTAN", hoursPay: true, hoursSalary: 20, status: "PROCESSED" },
    });
    await signInAs(finance);
    expect(await linkFreshlogEmail(mentor.id, "m@gmail.com")).toMatchObject({ ok: false, error: expect.stringMatching(/already been paid/) });
  });
});
