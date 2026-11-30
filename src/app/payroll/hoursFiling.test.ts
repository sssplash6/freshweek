import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/email", () => ({
  sendEmail: vi.fn(async () => {}),
  sendEmails: vi.fn(async () => {}),
}));
// Production holds one month open by hand (PAYROLL_HELD_OPEN); these tests
// walk through ordinary months, so the hold is lifted here.
vi.mock("@/lib/payrollTypes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payrollTypes")>()),
  PAYROLL_HELD_OPEN: null,
  isHeldOpenPeriod: () => false,
}));

import { prisma } from "@/lib/prisma";
import { submitPayroll } from "@/app/payroll/actions";
import { processSubmission, unprocessSubmission } from "@/lib/payroll";
import {
  DEC_WINDOW,
  FakeFreshlog,
  filingForm,
  JAN_WINDOW,
  makeDepartment,
  makeUser,
  seat,
  signInAs,
} from "@/test/payroll";

const MENTOR = "mentor@freshman.academy";

let freshlog: FakeFreshlog;

async function setup() {
  const dept = await makeDepartment("Mentoring");
  const mentor = await makeUser(MENTOR, "Mira Mentor");
  const lead = await makeUser("lead@freshman.academy", "Lena Lead");
  await seat(mentor.id, dept.id, "MEMBER");
  await seat(lead.id, dept.id, "LEAD");
  return { dept, mentor, lead };
}

async function file(user: { id: string; email: string | null }, form: FormData) {
  await signInAs(user);
  return submitPayroll(form);
}

async function requestOf(userId: string) {
  return prisma.payrollSubmission.findFirstOrThrow({
    where: { userId },
    orderBy: { createdAt: "desc" },
    include: {
      hoursLines: { orderBy: { position: "asc" } },
      parts: { orderBy: { position: "asc" } },
      pdf: { select: { id: true } },
      period: true,
    },
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DEC_WINDOW);
  freshlog = new FakeFreshlog();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("filing by hand (Freshlog not connected) — unchanged", () => {
  it("files the typed base salary and asks nothing of Freshlog", async () => {
    const { mentor } = await setup();
    vi.stubEnv("FRESHLOG_URL", "");
    const result = await file(mentor, filingForm({ baseSalary: 700 }));
    expect(result).toEqual({ ok: true });
    const r = await requestOf(mentor.id);
    expect(r).toMatchObject({ baseSalary: 700, netTotal: 700, status: "WITH_LEAD", hoursPay: false, hoursSalary: null });
    expect(r.hoursLines).toEqual([]);
    expect(r.pdf).not.toBeNull();
  });

  it("files by hand when Freshlog has no rate for them", async () => {
    const { mentor } = await setup();
    freshlog.install();
    expect(await file(mentor, filingForm({ baseSalary: 650 }))).toEqual({ ok: true });
    expect(await requestOf(mentor.id)).toMatchObject({ baseSalary: 650, hoursPay: false });
  });
});

describe("filing by the hour", () => {
  it("bills the hours as the base salary and ignores a typed one", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000);
    freshlog.log(MENTOR, { id: "a", minutes: 60 });
    freshlog.log(MENTOR, { id: "b", minutes: 90, date: "2026-12-16", centsPerHour: 2500 });
    freshlog.log(MENTOR, { id: "c", minutes: 7, date: "2026-12-20" });

    const result = await file(mentor, filingForm({ baseSalary: 99999 }));
    expect(result).toEqual({ ok: true });

    const r = await requestOf(mentor.id);
    // $20 + $37.50 + $2.333… = $59.833… → $60
    expect(r).toMatchObject({ hoursPay: true, hoursSalary: 60, baseSalary: 60, netTotal: 60, status: "WITH_LEAD" });
    expect(r.hoursLines.map((l) => [l.sessionId, l.minutes, l.centsPerHour, l.kind])).toEqual([
      ["a", 60, 2000, "NEW"],
      ["b", 90, 2500, "NEW"],
      ["c", 7, 2000, "NEW"],
    ]);
    expect(r.hoursLines[0].sessionDate.toISOString()).toBe("2026-12-02T00:00:00.000Z");
    expect(r.pdf).not.toBeNull();
    expect(freshlog.calls).toEqual(["/api/payroll/v1/hours?email=mentor%40freshman.academy"]);
  });

  it("never bills a session held before 1 December 2026, whatever date the rate starts", async () => {
    const { mentor } = await setup();
    // Freshlog lets a rate start on the 1st of the month it's typed in.
    freshlog.install().rate(MENTOR, 2000, "2026-11-01");
    freshlog.log(MENTOR, { id: "nov-20", date: "2026-11-20", minutes: 60 });
    freshlog.log(MENTOR, { id: "nov-30", date: "2026-11-30", minutes: 45 });
    freshlog.log(MENTOR, { id: "dec-01", date: "2026-12-01", minutes: 90 });

    // November itself, filed before December as it always is, stays a
    // typed-salary month.
    const { hoursSourceFor } = await import("@/lib/hoursBilling");
    expect(await hoursSourceFor(prisma, mentor, { year: 2026, month: 11 })).toEqual({ state: "manual" });

    expect(await file(mentor, filingForm({}))).toEqual({ ok: true });
    const r = await requestOf(mentor.id);
    expect(r.hoursLines.map((l) => [l.sessionId, l.minutes])).toEqual([["dec-01", 90]]);
    expect(r).toMatchObject({ hoursPay: true, baseSalary: 30 });
  });

  it("keeps department leads on a typed salary, Freshlog rate or not", async () => {
    const { lead, dept } = await setup();
    freshlog.install().rate("lead@freshman.academy", 3000).log("lead@freshman.academy", { id: "l", minutes: 120 });
    expect(await file(lead, filingForm({ baseSalary: 900 }))).toEqual({ ok: true });
    expect(await requestOf(lead.id)).toMatchObject({ hoursPay: false, baseSalary: 900 });
    expect((await requestOf(lead.id)).hoursLines).toEqual([]);
    // Not even asked of Freshlog.
    expect(freshlog.calls.filter((c) => c.includes("lead"))).toEqual([]);
    void dept;
  });

  it("counts the head of a mini department as a lead too", async () => {
    const { mentor } = await setup();
    const alumni = await makeDepartment("Alumni Council");
    await prisma.department.update({ where: { id: alumni.id }, data: { mini: true } });
    await seat(mentor.id, alumni.id, "LEAD");
    freshlog.install().rate(MENTOR, 3000).log(MENTOR, { id: "a", minutes: 60 });
    const res = await file(mentor, filingForm({
      parts: [{ departmentId: (await prisma.department.findFirstOrThrow({ where: { name: "Mentoring" } })).id, salary: "0" }, { departmentId: alumni.id, salary: "0" }],
      hoursDepartmentId: (await prisma.department.findFirstOrThrow({ where: { name: "Mentoring" } })).id,
      ledgerDepartmentId: alumni.id,
    }));
    expect(res).toEqual({ ok: true });
    expect(await requestOf(mentor.id)).toMatchObject({ hoursPay: false });
  });

  it("never bills a month filed as a lead after they step down", async () => {
    const { mentor, dept } = await setup();
    await prisma.departmentMembership.updateMany({ where: { userId: mentor.id, departmentId: dept.id }, data: { role: "LEAD" } });
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "dec", date: "2026-12-10", minutes: 120 });
    expect(await file(mentor, filingForm({ baseSalary: 900 }))).toEqual({ ok: true });
    const dec = await requestOf(mentor.id);
    expect(dec).toMatchObject({ hoursPay: false, baseSalary: 900 });
    await prisma.payrollSubmission.update({ where: { id: dec.id }, data: { status: "PROCESSED" } });

    // January: back to a plain mentor. December's session was covered by the
    // typed salary, including one logged late; only January's is billed.
    await prisma.departmentMembership.updateMany({ where: { userId: mentor.id, departmentId: dept.id }, data: { role: "MEMBER" } });
    freshlog.log(MENTOR, { id: "dec-late", date: "2026-12-20", minutes: 60 });
    freshlog.log(MENTOR, { id: "jan", date: "2027-01-08", minutes: 90 });
    vi.setSystemTime(JAN_WINDOW);
    expect(await file(mentor, filingForm({ baseSalary: 900 }))).toEqual({ ok: true });
    const jan = await requestOf(mentor.id);
    expect(jan.hoursLines.map((l) => [l.sessionId, l.minutes])).toEqual([["jan", 90]]);
    expect(jan).toMatchObject({ hoursPay: true, baseSalary: 30 });
  });

  it("puts a mentor who becomes a lead back on a typed salary", async () => {
    const { mentor, dept } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "dec", minutes: 60 });
    expect(await file(mentor, filingForm({}))).toEqual({ ok: true });
    const dec = await requestOf(mentor.id);
    expect(dec).toMatchObject({ hoursPay: true, baseSalary: 20 });
    await prisma.payrollSubmission.update({ where: { id: dec.id }, data: { status: "PROCESSED" } });

    await prisma.departmentMembership.updateMany({ where: { userId: mentor.id, departmentId: dept.id }, data: { role: "LEAD" } });
    freshlog.log(MENTOR, { id: "jan", date: "2027-01-08", minutes: 90 });
    vi.setSystemTime(JAN_WINDOW);
    expect(await file(mentor, filingForm({ baseSalary: 1200 }))).toEqual({ ok: true });
    expect(await requestOf(mentor.id)).toMatchObject({ hoursPay: false, baseSalary: 1200 });
  });

  it("never bills a month filed by hand while Freshlog was down", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "dec", minutes: 60 });
    freshlog.down = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await file(mentor, filingForm({ baseSalary: 500 }))).toEqual({ ok: true });
    const dec = await requestOf(mentor.id);
    expect(dec).toMatchObject({ hoursPay: false });
    await prisma.payrollSubmission.update({ where: { id: dec.id }, data: { status: "PROCESSED" } });
    freshlog.down = false;
    freshlog.log(MENTOR, { id: "jan", date: "2027-01-08", minutes: 30 });
    vi.setSystemTime(JAN_WINDOW);
    expect(await file(mentor, filingForm({}))).toEqual({ ok: true });
    expect((await requestOf(mentor.id)).hoursLines.map((l) => l.sessionId)).toEqual(["jan"]);
  });

  it("leaves a month by hand when the first rate starts after it", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2500, "2027-01-01");
    expect(await file(mentor, filingForm({ baseSalary: 300 }))).toEqual({ ok: true });
    const dec = await requestOf(mentor.id);
    expect(dec).toMatchObject({ hoursPay: false, baseSalary: 300 });
    await prisma.payrollSubmission.update({ where: { id: dec.id }, data: { status: "PROCESSED" } });

    freshlog.log(MENTOR, { id: "j", date: "2027-01-05", minutes: 60 });
    vi.setSystemTime(JAN_WINDOW);
    expect(await file(mentor, filingForm({ baseSalary: 300 }))).toEqual({ ok: true });
    expect(await requestOf(mentor.id)).toMatchObject({ hoursPay: true, baseSalary: 25 });
  });

  it("looks a person up under the Freshlog email finance linked", async () => {
    const { mentor } = await setup();
    await prisma.user.update({ where: { id: mentor.id }, data: { freshlogEmail: "mira.personal@gmail.com" } });
    freshlog.install().rate("mira.personal@gmail.com", 2000).log("mira.personal@gmail.com", { id: "a", minutes: 60 });
    expect(await file(mentor, filingForm({}))).toEqual({ ok: true });
    expect(await requestOf(mentor.id)).toMatchObject({ hoursPay: true, baseSalary: 20 });
  });

  it("files a month with no sessions at $0", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000);
    expect(await file(mentor, filingForm({}))).toEqual({ ok: true });
    expect(await requestOf(mentor.id)).toMatchObject({ hoursPay: true, baseSalary: 0, hoursSalary: 0 });
  });

  it("re-bills from scratch on an edit, and never counts its own lines as billed", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 60 });
    await file(mentor, filingForm({}));
    freshlog.log(MENTOR, { id: "b", minutes: 30, date: "2026-12-28" });
    expect(await file(mentor, filingForm({}))).toEqual({ ok: true });
    const r = await requestOf(mentor.id);
    expect(r.hoursLines.map((l) => [l.sessionId, l.minutes])).toEqual([["a", 60], ["b", 30]]);
    expect(r.baseSalary).toBe(30);
    expect(await prisma.payrollSubmission.count()).toBe(1);
  });

  it("supersedes any adjustment when the request is re-filed", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 60 });
    await file(mentor, filingForm({}));
    const r = await requestOf(mentor.id);
    await prisma.payrollHoursAdjustment.create({
      data: { submissionId: r.id, requestedById: mentor.id, note: "x", status: "APPROVED", amount: 40 },
    });
    await file(mentor, filingForm({}));
    expect(await prisma.payrollHoursAdjustment.findFirst()).toMatchObject({ status: "SUPERSEDED" });
  });

  it("bills next month only what is new, and reverses corrections to what was paid", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000);
    freshlog.log(MENTOR, { id: "a", minutes: 60 });
    freshlog.log(MENTOR, { id: "b", minutes: 60, date: "2026-12-10" });
    await file(mentor, filingForm({}));
    const dec = await requestOf(mentor.id);
    expect((await processSubmission({ submissionId: dec.id, actorId: mentor.id })).ok).toBe(true);

    // In January: "b" is cut to 30 min, "a" voided, a December session logged
    // late, and a January one.
    vi.setSystemTime(JAN_WINDOW);
    freshlog.log(MENTOR, { id: "b", minutes: 30, date: "2026-12-10" });
    freshlog.void(MENTOR, "a");
    freshlog.log(MENTOR, { id: "late", minutes: 45, date: "2026-12-30", loggedAt: "2027-01-05T09:00:00.000Z" });
    freshlog.log(MENTOR, { id: "jan", minutes: 60, date: "2027-01-12" });
    expect(await file(mentor, filingForm({}))).toEqual({ ok: true });

    const jan = await requestOf(mentor.id);
    expect(jan.id).not.toBe(dec.id);
    expect(jan.hoursLines.map((l) => [l.sessionId, l.minutes, l.kind])).toEqual([
      ["a", -60, "REMOVED"],
      ["b", -30, "LESS"],
      ["late", 45, "NEW"],
      ["jan", 60, "NEW"],
    ]);
    // −$20 − $10 + $15 + $20 = $5
    expect(jan.baseSalary).toBe(5);
    expect(jan.hoursLines[0].student).toBe("Student a"); // labelled from the copy
  });

  it("refuses a month whose corrections outweigh its new hours", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 120 });
    await file(mentor, filingForm({}));
    await processSubmission({ submissionId: (await requestOf(mentor.id)).id, actorId: mentor.id });
    vi.setSystemTime(JAN_WINDOW);
    freshlog.void(MENTOR, "a");
    const result = await file(mentor, filingForm({}));
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toMatch(/Tell finance/);
    expect(await prisma.payrollSubmission.count()).toBe(1);
  });

  it("re-bills the hours of a request that expired", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 60 });
    await file(mentor, filingForm({}));
    await prisma.payrollSubmission.updateMany({ data: { status: "EXPIRED" } });
    vi.setSystemTime(JAN_WINDOW);
    expect(await file(mentor, filingForm({}))).toEqual({ ok: true });
    const jan = await requestOf(mentor.id);
    expect(jan.hoursLines.map((l) => [l.sessionId, l.minutes])).toEqual([["a", 60]]);
  });

  it("never bills a session twice, even across two FreshWeek accounts", async () => {
    const { mentor, dept } = await setup();
    const second = await makeUser("mira2@freshman.academy", "Mira again");
    await seat(second.id, dept.id);
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 60 });
    await file(mentor, filingForm({}));
    // Someone links the second account to the same Freshlog mentor.
    freshlog.mentors.set("mira2@freshman.academy", { ...freshlog.mentors.get(MENTOR)!, email: "mira2@freshman.academy" });
    expect(await file(second, filingForm({}))).toEqual({ ok: true });
    expect(await requestOf(second.id)).toMatchObject({ baseSalary: 0 });
    expect((await requestOf(second.id)).hoursLines).toEqual([]);
  });

  it("lets neither of two accounts on one Freshlog email file until finance separates them", async () => {
    const { mentor, dept } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 60 });
    // Finance linked an account to this address before the mentor signed up
    // under it themselves — the one case linking can't refuse.
    const other = await makeUser("other@freshman.academy", "Other Person");
    await seat(other.id, dept.id);
    await prisma.user.update({ where: { id: other.id }, data: { freshlogEmail: MENTOR } });

    for (const who of [mentor, other]) {
      expect(await file(who, filingForm({}))).toMatchObject({
        ok: false,
        error: expect.stringMatching(/Another FreshWeek account also takes its hours/),
      });
    }
    expect(await prisma.payrollSubmission.count()).toBe(0);
    expect(await prisma.payrollHoursLine.count()).toBe(0);

    // Someone outside any department can't file, so they don't count.
    await prisma.departmentMembership.deleteMany({ where: { userId: other.id } });
    expect(await file(mentor, filingForm({}))).toEqual({ ok: true });
    expect(await requestOf(mentor.id)).toMatchObject({ hoursPay: true, baseSalary: 20 });
  });

  it("puts the hours on the department picked, for someone in two", async () => {
    const { mentor, dept } = await setup();
    const research = await makeDepartment("Research");
    await seat(mentor.id, research.id);
    freshlog.install().rate(MENTOR, 3000).log(MENTOR, { id: "a", minutes: 120 });
    const result = await file(
      mentor,
      filingForm({
        parts: [
          { departmentId: dept.id, salary: "5000" }, // typed, ignored
          { departmentId: research.id, salary: "400" },
        ],
        ledgerDepartmentId: research.id,
        hoursDepartmentId: dept.id,
      }),
    );
    expect(result).toEqual({ ok: true });
    const r = await requestOf(mentor.id);
    expect(r.parts.map((p) => [p.departmentName, p.salary, p.carriesHours, p.carriesLedger])).toEqual([
      ["Mentoring", 60, true, false],
      ["Research", 400, false, true],
    ]);
    expect(r).toMatchObject({ baseSalary: 460, hoursSalary: 60, hoursPay: true });
  });

  it("requires a department for the hours when the request is split", async () => {
    const { mentor, dept } = await setup();
    const research = await makeDepartment("Research");
    await seat(mentor.id, research.id);
    freshlog.install().rate(MENTOR, 3000);
    const result = await file(
      mentor,
      filingForm({
        parts: [
          { departmentId: dept.id, salary: "0" },
          { departmentId: research.id, salary: "400" },
        ],
        ledgerDepartmentId: research.id,
      }),
    );
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/which department pays your Freshlog hours/) });
  });
});

describe("when Freshlog can't be trusted", () => {
  it("lets someone never paid by the hour file by hand while Freshlog is down", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000);
    freshlog.down = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await file(mentor, filingForm({ baseSalary: 500 }))).toEqual({ ok: true });
    expect(await requestOf(mentor.id)).toMatchObject({ hoursPay: false, baseSalary: 500 });
  });

  it("refuses someone paid by the hour before while Freshlog is down", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 60 });
    await file(mentor, filingForm({}));
    await processSubmission({ submissionId: (await requestOf(mentor.id)).id, actorId: mentor.id });
    vi.setSystemTime(JAN_WINDOW);
    freshlog.down = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await file(mentor, filingForm({ baseSalary: 500 }));
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/can't reach Freshlog/) });
    expect(await prisma.payrollSubmission.count()).toBe(1);
  });

  it("refuses someone paid by the hour before whom Freshlog no longer knows", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 60 });
    await file(mentor, filingForm({}));
    await processSubmission({ submissionId: (await requestOf(mentor.id)).id, actorId: mentor.id });
    vi.setSystemTime(JAN_WINDOW);
    freshlog.mentors.clear();
    const result = await file(mentor, filingForm({ baseSalary: 500 }));
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/no account/) });
  });
});

describe("paying an hours request", () => {
  it("pays when Freshlog still shows what was billed", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 60 });
    await file(mentor, filingForm({}));
    // Growing after filing is fine: the extra goes on the next request.
    freshlog.log(MENTOR, { id: "a", minutes: 75 });
    const r = await requestOf(mentor.id);
    expect(await processSubmission({ submissionId: r.id, actorId: mentor.id })).toMatchObject({ ok: true });
  });

  it("refuses to pay when a billed session shrank or vanished after filing", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 60 }).log(MENTOR, { id: "b", minutes: 30 });
    await file(mentor, filingForm({}));
    freshlog.log(MENTOR, { id: "a", minutes: 45 });
    freshlog.void(MENTOR, "b");
    const r = await requestOf(mentor.id);
    const result = await processSubmission({ submissionId: r.id, actorId: mentor.id });
    expect(result).toMatchObject({ ok: false });
    expect((result as { reasons: string[] }).reasons).toEqual([
      expect.stringMatching(/45 min.*60 min were billed/),
      expect.stringMatching(/no longer shows/),
    ]);
    expect((await requestOf(mentor.id)).status).toBe("WITH_LEAD");
  });

  it("refuses to pay while Freshlog is down", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 60 });
    await file(mentor, filingForm({}));
    freshlog.down = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await processSubmission({ submissionId: (await requestOf(mentor.id)).id, actorId: mentor.id });
    expect(result).toMatchObject({ ok: false, reasons: [expect.stringMatching(/can't be checked/)] });
  });

  it("won't undo a payment once a later request has billed on top of it", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 60 });
    await file(mentor, filingForm({}));
    const dec = await requestOf(mentor.id);
    await processSubmission({ submissionId: dec.id, actorId: mentor.id });
    vi.setSystemTime(JAN_WINDOW);
    freshlog.void(MENTOR, "a");
    freshlog.log(MENTOR, { id: "jan", minutes: 120, date: "2027-01-10" });
    await file(mentor, filingForm({}));
    await expect(unprocessSubmission({ submissionId: dec.id, actorId: mentor.id })).rejects.toThrow(/later request/);
    expect((await prisma.payrollSubmission.findUniqueOrThrow({ where: { id: dec.id } })).status).toBe("PROCESSED");
  });

  it("undoes a payment when nothing later depends on it", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 60 });
    await file(mentor, filingForm({}));
    const dec = await requestOf(mentor.id);
    await processSubmission({ submissionId: dec.id, actorId: mentor.id });
    await unprocessSubmission({ submissionId: dec.id, actorId: mentor.id });
    expect((await prisma.payrollSubmission.findUniqueOrThrow({ where: { id: dec.id } })).status).toBe("WITH_LEAD");
  });
});

describe("fines and bonuses on an hours request", () => {
  it("adds bonuses and takes fines off the hours salary, then settles both when paid", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 300 }); // $100
    const bonus = await prisma.bonus.create({ data: { userId: mentor.id, amount: 30, note: "Great month" } });
    const fine = await prisma.penalty.create({ data: { userId: mentor.id, amount: 25, note: "Late report" } });
    // Half of a second fine was already settled in cash: only the rest is deducted.
    const halfPaid = await prisma.penalty.create({ data: { userId: mentor.id, amount: 20, paidAmount: 10 } });

    expect(await file(mentor, filingForm({ baseSalary: 5000 }))).toEqual({ ok: true });
    const r = await requestOf(mentor.id);
    // $100 hours + $30 bonus − $25 − $10 fines
    expect(r).toMatchObject({ hoursPay: true, hoursSalary: 100, baseSalary: 100, bonusesTotal: 30, finesTotal: 35, netTotal: 95 });

    expect(await processSubmission({ submissionId: r.id, actorId: mentor.id })).toMatchObject({ ok: true });
    expect(await prisma.bonus.findUniqueOrThrow({ where: { id: bonus.id } })).toMatchObject({ payrollSubmissionId: r.id });
    expect(await prisma.penalty.findUniqueOrThrow({ where: { id: fine.id } })).toMatchObject({ paidAmount: 25, paidAt: expect.any(Date) });
    expect(await prisma.penalty.findUniqueOrThrow({ where: { id: halfPaid.id } })).toMatchObject({ paidAmount: 20, paidAt: expect.any(Date) });
    expect(await prisma.finePayment.findMany({ where: { source: "PAYROLL" }, select: { amount: true }, orderBy: { amount: "asc" } })).toEqual([
      { amount: 10 },
      { amount: 25 },
    ]);
  });

  it("doesn't deduct or pay the same fine or bonus again next month", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 300 }); // $100
    await prisma.bonus.create({ data: { userId: mentor.id, amount: 30 } });
    await prisma.penalty.create({ data: { userId: mentor.id, amount: 25 } });
    await file(mentor, filingForm({}));
    await processSubmission({ submissionId: (await requestOf(mentor.id)).id, actorId: mentor.id });

    vi.setSystemTime(JAN_WINDOW);
    freshlog.log(MENTOR, { id: "jan", minutes: 60, date: "2027-01-10" }); // $20
    expect(await file(mentor, filingForm({}))).toEqual({ ok: true });
    expect(await requestOf(mentor.id)).toMatchObject({ hoursSalary: 20, bonusesTotal: 0, finesTotal: 0, netTotal: 20 });
  });

  it("refuses a month whose fines are more than the hours and bonuses", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 60 }); // $20
    await prisma.penalty.create({ data: { userId: mentor.id, amount: 50 } });
    const result = await file(mentor, filingForm({ baseSalary: 900 }));
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/fines.*below zero/) });
    expect(await prisma.payrollSubmission.count({ where: { userId: mentor.id } })).toBe(0);
  });
});
