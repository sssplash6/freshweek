import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/lib/email", () => ({
  sendEmail: vi.fn(async () => true),
  sendEmails: vi.fn(async () => true),
}));
// Production holds one month open by hand (PAYROLL_HELD_OPEN); this checks an
// ordinary month, so the hold is lifted here.
vi.mock("@/lib/payrollTypes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payrollTypes")>()),
  PAYROLL_HELD_OPEN: null,
  isHeldOpenPeriod: () => false,
}));

import { sendEmails } from "@/lib/email";
import { reconcilePayrollReminders } from "@/lib/payroll";
import { DEC_WINDOW, FakeFreshlog, makeDepartment, makeUser, seat } from "@/test/payroll";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DEC_WINDOW);
  vi.mocked(sendEmails).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("sends hourly and typed-salary people one reminder text, true for both, without asking Freshlog", async () => {
  const dept = await makeDepartment("Mentoring");
  const mentor = await makeUser("mentor@freshman.academy", "Mira Mentor");
  const lead = await makeUser("lead@freshman.academy", "Lena Lead");
  await seat(mentor.id, dept.id, "MEMBER");
  await seat(lead.id, dept.id, "LEAD");
  const freshlog = new FakeFreshlog().install().rate(mentor.email!, 1500);

  await reconcilePayrollReminders(DEC_WINDOW);

  expect(sendEmails).toHaveBeenCalledTimes(1);
  const emails = vi.mocked(sendEmails).mock.calls[0][0];
  expect(emails.map((e) => e.to).sort()).toEqual([lead.email, mentor.email]);
  for (const { to, text } of emails) {
    const name = to === mentor.email ? "Mira Mentor" : "Lena Lead";
    expect(text).toContain(
      `Hi ${name},\n\n` +
        "Filing for December 2026 opened this morning. Your bonuses and fines are pulled in automatically.\n\n" +
        "If you're paid by the hour, your salary comes from the sessions you logged in Freshlog, so check them there before you file: https://www.freshlog.net\n\n" +
        "Otherwise you type your salary. Add any expenses.\n\n" +
        "The window closes ",
    );
  }
  expect(freshlog.calls).toEqual([]);
});
