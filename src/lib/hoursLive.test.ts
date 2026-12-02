import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/email", () => ({
  sendEmail: vi.fn(async () => {}),
  sendEmails: vi.fn(async () => {}),
}));
vi.mock("@/lib/payrollTypes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payrollTypes")>()),
  PAYROLL_HELD_OPEN: null,
  isHeldOpenPeriod: () => false,
}));

import { prisma } from "@/lib/prisma";
import { submitPayroll } from "@/app/payroll/actions";
import { processSubmission } from "@/lib/payroll";
import { hoursPayCheck } from "@/lib/hoursBilling";
import { liveHoursFor } from "@/lib/hoursLive";
import { monthView } from "@/shared/hours-live/view";
import { GET } from "@/app/api/hours/live/route";
import { GET as serverGET } from "@/app/api/hours/v1/live/route";
import {
  DEC_WINDOW,
  FakeFreshlog,
  filingForm,
  makeDepartment,
  makeUser,
  seat,
  signInAs,
} from "@/test/payroll";

const MENTOR = "mentor@freshman.academy";
/** 10:00 Tashkent on 10 December 2026. */
const DEC_10 = new Date("2026-12-10T05:00:00.000Z");

let freshlog: FakeFreshlog;

async function setup() {
  const dept = await makeDepartment("Mentoring");
  const mentor = await makeUser(MENTOR, "Mira Mentor");
  const lead = await makeUser("lead@freshman.academy", "Lena Lead");
  await seat(mentor.id, dept.id, "MEMBER");
  await seat(lead.id, dept.id, "LEAD");
  return { dept, mentor: { ...mentor, freshlogEmail: null }, lead: { ...lead, freshlogEmail: null } };
}

function ok(live: Awaited<ReturnType<typeof liveHoursFor>>) {
  if (live.state !== "ok") throw new Error(`expected ok, got ${JSON.stringify(live)}`);
  return live.data;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DEC_10);
  freshlog = new FakeFreshlog();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("who gets the live card", () => {
  it("nobody while Freshlog isn't connected", async () => {
    const { mentor } = await setup();
    vi.stubEnv("FRESHLOG_URL", "");
    expect(await liveHoursFor(mentor)).toEqual({ state: "none" });
  });

  it("not department leads, and Freshlog isn't even asked", async () => {
    const { lead } = await setup();
    freshlog.install().rate("lead@freshman.academy", 3000);
    expect(await liveHoursFor(lead)).toEqual({ state: "none" });
    expect(freshlog.calls).toEqual([]);
  });

  it("not someone Freshlog has no rate for", async () => {
    const { mentor } = await setup();
    freshlog.install();
    expect(await liveHoursFor(mentor)).toEqual({ state: "none" });
  });

  it("says Freshlog is unavailable rather than nothing, so an open card keeps its figures", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000);
    freshlog.down = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await liveHoursFor(mentor)).toMatchObject({ state: "unavailable" });
  });

  it("a mentor whose rate starts later, with the day it starts", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2500, "2027-01-01");
    const data = ok(await liveHoursFor(mentor));
    expect(data).toMatchObject({ startsOn: "2027-01-01", today: "2026-12-10", sessions: [] });
  });
});

describe("the figures", () => {
  it("starts counting on 1 December 2026 even when the rate starts earlier", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000, "2026-11-01");
    freshlog.log(MENTOR, { id: "nov", date: "2026-11-30", minutes: 60 });
    freshlog.log(MENTOR, { id: "dec", date: "2026-12-01", minutes: 45 });
    const data = ok(await liveHoursFor(mentor));
    expect(data.startsOn).toBe("2026-12-01");
    expect(data.sessions.map((s) => s.id)).toEqual(["dec"]);
    expect(data.next).toEqual({ salary: 15, minutes: 45 });
  });

  it("marks sessions open, filed and paid as the month goes through payroll", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000);
    freshlog.log(MENTOR, { id: "a", date: "2026-12-02", minutes: 60 });
    freshlog.log(MENTOR, { id: "b", date: "2026-12-09", minutes: 30 });

    let data = ok(await liveHoursFor(mentor));
    expect(data.sessions.map((s) => [s.id, s.status])).toEqual([["a", "open"], ["b", "open"]]);
    const dec = monthView(data, "2026-12");
    // $20 + $10, exactly.
    expect(dec.minuteCents / 60).toBe(3000);
    expect(dec.byStatus).toEqual({ open: 180_000, filed: 0, paid: 0 });
    expect(data.next).toEqual({ salary: 30, minutes: 90 });

    // Filed at the end of the month…
    vi.setSystemTime(DEC_WINDOW);
    await signInAs(mentor);
    expect(await submitPayroll(filingForm({}))).toEqual({ ok: true });
    // …and a session logged after filing waits for the next request.
    freshlog.log(MENTOR, { id: "c", date: "2026-12-29", minutes: 15 });
    data = ok(await liveHoursFor(mentor));
    expect(data.sessions.map((s) => [s.id, s.status])).toEqual([["a", "filed"], ["b", "filed"], ["c", "open"]]);
    expect(data.next).toEqual({ salary: 5, minutes: 15 });
    expect(monthView(data, "2026-12").minuteCents / 60).toBe(3500);

    // Paid.
    const req = await prisma.payrollSubmission.findFirstOrThrow({ where: { userId: mentor.id } });
    expect((await processSubmission({ submissionId: req.id, actorId: mentor.id })).ok).toBe(true);
    data = ok(await liveHoursFor(mentor));
    expect(data.sessions.map((s) => [s.id, s.status])).toEqual([["a", "paid"], ["b", "paid"], ["c", "open"]]);
  });

  it("counts a missed session apart: in no hours, no money and no pay request", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000);
    freshlog.log(MENTOR, { id: "a", date: "2026-12-02", minutes: 60 });
    freshlog.miss(MENTOR, { id: "m", date: "2026-12-03", minutes: 45 });

    const data = ok(await liveHoursFor(mentor));
    expect(data.sessions.map((s) => [s.id, s.status, s.centsPerHour])).toEqual([
      ["a", "open", 2000],
      ["m", "missed", 0],
    ]);
    const dec = monthView(data, "2026-12");
    // $20 for the hour that was held; the 45 missed minutes add nothing.
    expect(dec.minutes).toBe(60);
    expect(dec.minuteCents / 60).toBe(2000);
    expect(dec.byStatus).toEqual({ open: 120_000, filed: 0, paid: 0 });
    expect(dec.missedMinutes).toBe(45);
    expect(dec.missedCount).toBe(1);
    expect(data.next).toEqual({ salary: 20, minutes: 60 });

    // Filing bills the attended session and nothing else.
    vi.setSystemTime(DEC_WINDOW);
    await signInAs(mentor);
    expect(await submitPayroll(filingForm({}))).toEqual({ ok: true });
    const sub = await prisma.payrollSubmission.findFirstOrThrow({
      where: { userId: mentor.id },
      select: { hoursSalary: true, hoursLines: { select: { sessionId: true, minutes: true } } },
    });
    expect(sub.hoursSalary).toBe(20);
    expect(sub.hoursLines).toEqual([{ sessionId: "a", minutes: 60 }]);
    // Still missed, still apart, once the rest is filed.
    const after = ok(await liveHoursFor(mentor));
    expect(after.sessions.map((s) => [s.id, s.status])).toEqual([["a", "filed"], ["m", "missed"]]);
    expect(after.next).toEqual({ salary: 0, minutes: 0 });
  });

  it("takes back a session billed as attended once it is marked missed", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000);
    freshlog.log(MENTOR, { id: "a", date: "2026-12-02", minutes: 60 });
    freshlog.log(MENTOR, { id: "b", date: "2026-12-09", minutes: 30 });
    vi.setSystemTime(DEC_WINDOW);
    await signInAs(mentor);
    expect(await submitPayroll(filingForm({}))).toEqual({ ok: true });
    const sub = await prisma.payrollSubmission.findFirstOrThrow({ where: { userId: mentor.id } });
    expect(await hoursPayCheck(sub.id)).toEqual([]);

    // The mentor corrects "a": the student never came.
    freshlog.miss(MENTOR, { id: "a", date: "2026-12-02", minutes: 60 });
    // Paying the request as filed would pay for it, so that is refused…
    const reasons = await hoursPayCheck(sub.id);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/missed by the student/);
    // …and the next request carries the hour back.
    const data = ok(await liveHoursFor(mentor));
    expect(data.sessions.map((s) => [s.id, s.status])).toEqual([["a", "missed"], ["b", "filed"]]);
    expect(data.next).toEqual({ salary: -20, minutes: -60 });
  });

  it("leaves out a month filed by hand, which is never billed by the hour", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000);
    freshlog.log(MENTOR, { id: "a", date: "2026-12-02", minutes: 60 });
    // December filed by hand while Freshlog was down.
    freshlog.down = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.setSystemTime(DEC_WINDOW);
    await signInAs(mentor);
    expect(await submitPayroll(filingForm({ baseSalary: 700 }))).toEqual({ ok: true });
    freshlog.down = false;

    const data = ok(await liveHoursFor(mentor));
    expect(data.sessions.map((s) => [s.id, s.status])).toEqual([["a", "typed"]]);
    expect(monthView(data, "2026-12").minuteCents).toBe(0);
    expect(data.next).toEqual({ salary: 0, minutes: 0 });
  });
});

describe("GET /api/hours/live", () => {
  it("refuses without a session", async () => {
    const { auth } = await import("@/auth");
    (auth as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
  });

  it("answers with the caller's own figures, uncached", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", date: "2026-12-02", minutes: 30 });
    await signInAs(mentor);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toMatchObject({ state: "ok", data: { sessions: [{ id: "a", status: "open" }] } });
    expect(freshlog.calls).toEqual(["/api/payroll/v1/hours?email=mentor%40freshman.academy"]);
  });
});

describe("GET /api/hours/v1/live (Freshlog's server)", () => {
  const ask = (email: string | null, key: string | null = "test-secret") =>
    serverGET(
      new Request(`https://freshweek.test/api/hours/v1/live${email === null ? "" : `?email=${encodeURIComponent(email)}`}`, {
        headers: key === null ? {} : { authorization: `Bearer ${key}` },
      }),
    );

  it("answers nobody without the shared secret", async () => {
    vi.stubEnv("FRESHLOG_API_SECRET", "");
    expect((await ask(MENTOR)).status).toBe(503);
    freshlog.install();
    expect((await ask(MENTOR, null)).status).toBe(401);
    expect((await ask(MENTOR, "wrong")).status).toBe(401);
    expect((await ask(null)).status).toBe(400);
  });

  it("answers the same figures as the mentor's own dashboard card", async () => {
    const { mentor } = await setup();
    freshlog.install().rate(MENTOR, 2000).log(MENTOR, { id: "a", date: "2026-12-02", minutes: 90 });
    const res = await ask("Mentor@Freshman.Academy");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toEqual(JSON.parse(JSON.stringify(await liveHoursFor(mentor))));
    expect(body).toMatchObject({ state: "ok", data: { sessions: [{ id: "a", status: "open" }], next: { salary: 30 } } });
  });

  it("finds an account linked to a different Freshlog email by hand", async () => {
    const { mentor } = await setup();
    await prisma.user.update({ where: { id: mentor.id }, data: { freshlogEmail: "mira@gmail.com" } });
    freshlog.install().rate("mira@gmail.com", 2000);
    expect(await (await ask("mira@gmail.com")).json()).toMatchObject({ state: "ok" });
    // …and no longer answers for its sign-in address.
    expect(await (await ask(MENTOR)).json()).toMatchObject({ state: "blocked", message: expect.stringMatching(/no FreshWeek account/) });
  });

  it("says so when nobody, or two accounts, file on that email", async () => {
    const { dept } = await setup();
    freshlog.install().rate("new@gmail.com", 2000).rate(MENTOR, 2000);
    expect(await (await ask("new@gmail.com")).json()).toMatchObject({ state: "blocked", message: expect.stringMatching(/Sign up at freshweek\.org/) });
    const twin = await makeUser("twin@freshman.academy", "Twin");
    await seat(twin.id, dept.id);
    await prisma.user.update({ where: { id: twin.id }, data: { freshlogEmail: MENTOR } });
    expect(await (await ask(MENTOR)).json()).toMatchObject({ state: "blocked", message: expect.stringMatching(/Another FreshWeek account/) });
  });

  it("shows leads nothing, as on their dashboard", async () => {
    await setup();
    freshlog.install().rate("lead@freshman.academy", 3000);
    expect(await (await ask("lead@freshman.academy")).json()).toEqual({ state: "none" });
  });
});
