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
import { decideHoursAdjustment, requestHoursAdjustment } from "@/app/payroll/hoursActions";
import { approveAsLead } from "@/app/payroll/team/actions";
import { processSubmission } from "@/lib/payroll";
import { parseAdjustmentAmount } from "@/lib/hoursAdjust";
import { DEC_WINDOW, FakeFreshlog, filingForm, makeDepartment, makeUser, seat, signInAs } from "@/test/payroll";

const MENTOR = "mentor@freshman.academy";
let freshlog: FakeFreshlog;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DEC_WINDOW);
  freshlog = new FakeFreshlog().install();
  freshlog.rate(MENTOR, 2000).log(MENTOR, { id: "a", minutes: 120 }); // $40
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function filed() {
  const dept = await makeDepartment("Mentoring");
  const mentor = await makeUser(MENTOR, "Mira Mentor");
  const lead = await makeUser("lead@freshman.academy", "Lena Lead");
  const finance = await makeUser("valera@freshman.academy", "Valera Finance");
  await seat(mentor.id, dept.id);
  await seat(lead.id, dept.id, "LEAD");
  await signInAs(mentor);
  expect(await submitPayroll(filingForm({}))).toEqual({ ok: true });
  const sub = await prisma.payrollSubmission.findFirstOrThrow({ where: { userId: mentor.id } });
  return { dept, mentor, lead, finance, sub };
}

async function ask(user: { id: string; email: string | null }, submissionId: string, note = "A session on the 5th isn't logged", expected = "60") {
  await signInAs(user);
  return requestHoursAdjustment(submissionId, { note, expectedSalary: expected });
}

describe("asking for a change", () => {
  it("records the ask and blocks approval and payment until it's decided", async () => {
    const { mentor, lead, sub } = await filed();
    expect(await ask(mentor, sub.id)).toEqual({ ok: true });
    expect(await prisma.payrollHoursAdjustment.findFirst()).toMatchObject({ status: "PENDING", expectedSalary: 60 });
    expect(await prisma.notification.count({ where: { userId: lead.id } })).toBeGreaterThan(0);

    await signInAs(lead);
    expect(await approveAsLead(sub.id)).toMatchObject({ ok: false, error: expect.stringMatching(/decide that first/) });
    expect(await processSubmission({ submissionId: sub.id, actorId: lead.id })).toMatchObject({
      ok: false,
      reasons: [expect.stringMatching(/hasn't been decided/)],
    });
  });

  it("allows one open ask at a time, only by the filer, only on the lead's desk", async () => {
    const { mentor, lead, sub } = await filed();
    expect(await ask(lead, sub.id)).toMatchObject({ ok: false });
    expect(await ask(mentor, sub.id, "")).toMatchObject({ ok: false });
    expect(await ask(mentor, sub.id, "x", "12.5")).toMatchObject({ ok: false });
    expect(await ask(mentor, sub.id)).toEqual({ ok: true });
    expect(await ask(mentor, sub.id)).toMatchObject({ ok: false, error: expect.stringMatching(/already asked/) });
    await prisma.payrollSubmission.update({ where: { id: sub.id }, data: { status: "SUBMITTED" } });
    await prisma.payrollHoursAdjustment.deleteMany();
    expect(await ask(mentor, sub.id)).toMatchObject({ ok: false, error: expect.stringMatching(/left your lead's desk/) });
  });
});

describe("deciding", () => {
  it("lets the lead approve a signed amount, which moves the salary and the net", async () => {
    const { mentor, lead, sub } = await filed();
    await ask(mentor, sub.id);
    const adj = await prisma.payrollHoursAdjustment.findFirstOrThrow();
    await signInAs(lead);
    expect(await decideHoursAdjustment(adj.id, { approve: true, amount: "+20", note: "Session on Dec 5 confirmed", notInFreshlog: true })).toEqual({ ok: true });
    const after = await prisma.payrollSubmission.findUniqueOrThrow({ where: { id: sub.id } });
    expect(after).toMatchObject({ hoursSalary: 40, baseSalary: 60, netTotal: 60, status: "WITH_LEAD" });
    expect(await prisma.payrollHoursAdjustment.findFirstOrThrow()).toMatchObject({ status: "APPROVED", amount: 20, decidedById: lead.id });
    // Now the request can be approved and paid.
    expect(await approveAsLead(sub.id)).toEqual({ ok: true });
  });

  it("keeps the bonuses and fines when an adjustment moves the hours salary", async () => {
    const dept = await makeDepartment("Mentoring");
    const mentor = await makeUser(MENTOR, "Mira Mentor");
    const lead = await makeUser("lead@freshman.academy", "Lena Lead");
    await seat(mentor.id, dept.id);
    await seat(lead.id, dept.id, "LEAD");
    await prisma.bonus.create({ data: { userId: mentor.id, amount: 15 } });
    await prisma.penalty.create({ data: { userId: mentor.id, amount: 5 } });
    await signInAs(mentor);
    expect(await submitPayroll(filingForm({}))).toEqual({ ok: true });
    const sub = await prisma.payrollSubmission.findFirstOrThrow({ where: { userId: mentor.id } });
    // $40 hours + $15 − $5
    expect(sub).toMatchObject({ hoursSalary: 40, netTotal: 50 });

    await ask(mentor, sub.id);
    await signInAs(lead);
    const adj = await prisma.payrollHoursAdjustment.findFirstOrThrow();
    expect(await decideHoursAdjustment(adj.id, { approve: true, amount: "-10", note: "One session was 30 min shorter" })).toEqual({ ok: true });
    expect(await prisma.payrollSubmission.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({
      baseSalary: 30,
      bonusesTotal: 15,
      finesTotal: 5,
      netTotal: 40,
    });
  });

  it("approves a raise only once the decider confirms it isn't a Freshlog session", async () => {
    const { mentor, lead, sub } = await filed();
    await ask(mentor, sub.id);
    const adj = await prisma.payrollHoursAdjustment.findFirstOrThrow();
    await signInAs(lead);
    expect(await decideHoursAdjustment(adj.id, { approve: true, amount: "+20", note: "Dec 5" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/paid twice/),
    });
    expect(await prisma.payrollHoursAdjustment.findFirstOrThrow()).toMatchObject({ status: "PENDING" });
    expect(await prisma.payrollSubmission.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ baseSalary: 40 });
    // A cut needs no such confirmation: it can't pay anything twice.
    expect(await decideHoursAdjustment(adj.id, { approve: true, amount: "-5", note: "Ran short" })).toEqual({ ok: true });
    expect(await prisma.payrollSubmission.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ baseSalary: 35 });
  });

  it("declines with a reason and leaves the money alone", async () => {
    const { mentor, lead, sub } = await filed();
    await ask(mentor, sub.id);
    const adj = await prisma.payrollHoursAdjustment.findFirstOrThrow();
    await signInAs(lead);
    expect(await decideHoursAdjustment(adj.id, { approve: false, amount: "", note: "" })).toMatchObject({ ok: false });
    expect(await decideHoursAdjustment(adj.id, { approve: false, amount: "", note: "Log it in Freshlog instead" })).toEqual({ ok: true });
    expect(await prisma.payrollSubmission.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ baseSalary: 40 });
    expect(await decideHoursAdjustment(adj.id, { approve: true, amount: "5", note: "again", notInFreshlog: true })).toMatchObject({ ok: false });
  });

  it("refuses the filer, outsiders, bad amounts and going below zero", async () => {
    const { mentor, lead, finance, sub } = await filed();
    await ask(mentor, sub.id);
    const adj = await prisma.payrollHoursAdjustment.findFirstOrThrow();
    await signInAs(mentor);
    expect(await decideHoursAdjustment(adj.id, { approve: true, amount: "100", note: "me", notInFreshlog: true })).toMatchObject({ ok: false });
    await signInAs(finance); // there is a lead, so finance doesn't decide
    expect(await decideHoursAdjustment(adj.id, { approve: true, amount: "10", note: "x", notInFreshlog: true })).toMatchObject({ ok: false });
    await signInAs(lead);
    expect(await decideHoursAdjustment(adj.id, { approve: true, amount: "0", note: "x" })).toMatchObject({ ok: false });
    expect(await decideHoursAdjustment(adj.id, { approve: true, amount: "1.5", note: "x" })).toMatchObject({ ok: false });
    expect(await decideHoursAdjustment(adj.id, { approve: true, amount: "-41", note: "x" })).toMatchObject({ ok: false, error: expect.stringMatching(/below zero/) });
    expect(await prisma.payrollHoursAdjustment.findFirstOrThrow()).toMatchObject({ status: "PENDING" });
  });

  it("sends the ask to finance when the filer's department has no lead", async () => {
    const dept = await makeDepartment("Mentoring");
    const mentor = await makeUser(MENTOR, "Mira Mentor");
    const finance = await makeUser("valera@freshman.academy", "Valera Finance");
    await seat(mentor.id, dept.id);
    await signInAs(mentor);
    await submitPayroll(filingForm({}));
    const sub = await prisma.payrollSubmission.findFirstOrThrow();
    expect(sub).toMatchObject({ hoursPay: true });
    expect(await ask(mentor, sub.id)).toEqual({ ok: true });
    const adj = await prisma.payrollHoursAdjustment.findFirstOrThrow();
    expect(await decideHoursAdjustment(adj.id, { approve: true, amount: "10", note: "x", notInFreshlog: true })).toMatchObject({ ok: false });
    await signInAs(finance);
    expect(await decideHoursAdjustment(adj.id, { approve: true, amount: "10", note: "Checked", notInFreshlog: true })).toEqual({ ok: true });
    // Finance decided it on its own desk, before paying.
    expect(await prisma.payrollSubmission.findFirstOrThrow()).toMatchObject({ status: "SUBMITTED", hoursSalary: 40, baseSalary: 50 });
  });
});

describe("parseAdjustmentAmount", () => {
  it("reads signed whole dollars", () => {
    expect(parseAdjustmentAmount("+40")).toBe(40);
    expect(parseAdjustmentAmount("-15")).toBe(-15);
    expect(parseAdjustmentAmount("−15")).toBe(-15);
    expect(parseAdjustmentAmount(" 7 ")).toBe(7);
    expect(parseAdjustmentAmount("0")).toBeNull();
    expect(parseAdjustmentAmount("1.5")).toBeNull();
    expect(parseAdjustmentAmount("abc")).toBeNull();
    expect(parseAdjustmentAmount("100001")).toBeNull();
  });
});
