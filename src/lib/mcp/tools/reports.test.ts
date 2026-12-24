import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { tashkentTodayYmd } from "@/lib/dailyReportTypes";
import { fromYmd, toYmd } from "@/lib/dates";
import { sendEmail, sendEmails } from "@/lib/email";
import { NOT_FOUND } from "@/lib/mcp/define";
import { forgetHits } from "@/lib/mcp/limits";
import { anAdmin, aTeam, noticesOf } from "@/lib/mcp/tools/people/fixtures";
import { prisma } from "@/lib/prisma";
import { anEmail, aPerson, callTool, wordsOf } from "@/test/mcp";

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
vi.mock("@/lib/email", () => ({
  sendEmail: vi.fn(async () => true),
  sendEmails: vi.fn(async () => true),
}));
beforeEach(() => {
  forgetHits();
  vi.mocked(sendEmail).mockClear();
  vi.mocked(sendEmails).mockClear();
});

async function aReporter(name = "Robin Writer") {
  const email = anEmail();
  vi.stubEnv("DAILY_REPORT_EMAILS", email);
  return aPerson({ name, email });
}
async function aReader() {
  const email = anEmail();
  vi.stubEnv("DAILY_REPORT_RECIPIENT", email);
  return aPerson({ name: "Reader", email });
}
const daysAgo = (n: number) =>
  toYmd(new Date(fromYmd(tashkentTodayYmd()).getTime() - n * 86_400_000));
/** Sent in good time, on the afternoon of its day. */
const reported = (userId: string, ymd: string, content: string) =>
  prisma.dailyReport.create({
    data: {
      userId,
      day: fromYmd(ymd),
      content,
      submittedAt: new Date(`${ymd}T12:00:00Z`),
    },
  });

describe("send_daily_report", () => {
  it("sends today's, telling its reader in the app and by email", async () => {
    const [me, reader] = [await aReporter(), await aReader()];
    const day = tashkentTodayYmd();
    const result = await callTool(me, "send_daily_report", {
      day,
      text: "  Wrote the plan.  ",
    });
    expect(result.isError).toBeFalsy();
    expect(await prisma.dailyReport.findMany()).toMatchObject([
      { userId: me.id, day: fromYmd(day), content: "Wrote the plan." },
    ]);
    expect(await noticesOf(reader.id)).toHaveLength(1);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it("says who heard of it, and claims no more", async () => {
    const [me] = [await aReporter(), await aReader()];
    const send = async (text: string) =>
      wordsOf(
        await callTool(me, "send_daily_report", {
          day: tashkentTodayYmd(),
          text,
          replace: true,
        }),
      );
    vi.stubEnv("RESEND_API_KEY", "");
    expect(await send("One")).toContain("Its reader was notified.");
    vi.stubEnv("RESEND_API_KEY", "test");
    expect(await send("Two")).toContain("Its reader was notified and emailed.");
    // Somebody who has never signed in.
    vi.stubEnv("DAILY_REPORT_RECIPIENT", anEmail());
    expect(await send("Three")).toContain("Its reader was emailed.");
    vi.stubEnv("RESEND_API_KEY", "");
    expect(await send("Four")).toContain("Nobody was notified");
  });

  it("replaces a report only when told to", async () => {
    const [me] = [await aReporter(), await aReader()];
    const day = daysAgo(3);
    await reported(me.id, day, "First");
    const again = (args: object) =>
      callTool(me, "send_daily_report", { day, text: "Second", ...args });

    const refused = await again({});
    expect(refused.isError).toBe(true);
    expect(wordsOf(refused)).toContain("replace: true");
    expect((await again({ text: "First", replace: true })).isError).toBe(true);
    expect(sendEmail).not.toHaveBeenCalled();

    expect((await again({ replace: true })).structuredContent).toMatchObject({
      replaced_text: "First",
    });
    expect(await prisma.dailyReport.findMany()).toMatchObject([
      { content: "Second" },
    ]);
  });

  it("takes no day the page has no box for", async () => {
    const me = await aReporter();
    await aReader();
    for (const day of [daysAgo(-1), daysAgo(20)])
      expect(
        (await callTool(me, "send_daily_report", { day, text: "Late" }))
          .isError,
      ).toBe(true);
    expect(await prisma.dailyReport.count()).toBe(0);
  });

  it("is a reporter's only", async () => {
    await aReporter();
    const reader = await aReader();
    const result = await callTool(reader, "send_daily_report", {
      day: tashkentTodayYmd(),
      text: "Hello",
    });
    expect(result.isError).toBe(true);
    expect(await prisma.dailyReport.count()).toBe(0);
  });
});

describe("list_my_daily_reports", () => {
  it("shows one's own days, newest first, and nobody else's", async () => {
    const me = await aReporter();
    const other = await aPerson();
    await reported(me.id, daysAgo(2), "Two days back");
    await reported(other.id, daysAgo(2), "Not mine");
    const result = await callTool(me, "list_my_daily_reports", { limit: 7 });
    const { days, this_week, today } = result.structuredContent as {
      today: string;
      days: { day: string; text: string | null; status: string }[];
      this_week: unknown[];
    };
    expect(today).toBe(tashkentTodayYmd());
    expect(days[0]).toMatchObject({ day: today, status: "pending" });
    expect(days.find((one) => one.day === daysAgo(2))?.text).toBe(
      "Two days back",
    );
    expect(days.map((one) => one.day)).toEqual(
      days
        .map((one) => one.day)
        .sort()
        .reverse(),
    );
    expect(this_week).toHaveLength(7);
    expect(JSON.stringify(result)).not.toContain("Not mine");
  });
});

describe("review_daily_reports", () => {
  it("gives its one reader the texts and the month", async () => {
    const [me, reader] = [await aReporter(), await aReader()];
    const day = daysAgo(1);
    await reported(me.id, day, "All done");
    const result = await callTool(reader, "review_daily_reports", {
      day,
      person_id: me.id,
    });
    expect(result.structuredContent).toMatchObject({
      day,
      month: day.slice(0, 7),
      reporters: [
        {
          person_id: me.id,
          name: "Robin",
          text: "All done",
          month: { sent: [day] },
        },
      ],
    });
    // A month and a day may differ: the survey is of one, the text of the other.
    const apart = await callTool(reader, "review_daily_reports", {
      day,
      month: "2026-11",
      person_id: me.id,
    });
    expect(apart.structuredContent).toMatchObject({
      day,
      month: "2026-11",
      reporters: [{ text: "All done", month: { sent: [] } }],
    });
  });

  it("refuses what the page would quietly move", async () => {
    const reader = await aReader();
    for (const given of [
      { day: daysAgo(-2) },
      { month: "2026-01" },
      { month: "2999-01" },
      { person_id: randomUUID() },
      // An account, but no reporter.
      { person_id: reader.id },
    ])
      expect(
        (await callTool(reader, "review_daily_reports", given)).isError,
      ).toBe(true);
  });

  it("is closed to an admin and to the reporters", async () => {
    const me = await aReporter();
    await aReader();
    await reported(me.id, daysAgo(1), "Private words");
    for (const who of [await anAdmin(), me]) {
      const result = await callTool(who, "review_daily_reports", {
        day: daysAgo(1),
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("Private words");
    }
  });
});

const filed = (reporterId: string, aboutId: string, reason = "No answer") =>
  prisma.colleagueReport.create({
    data: { reporterId, reason, subjects: { create: { userId: aboutId } } },
  });

describe("report_colleagues", () => {
  it("files one report about them all, and tells the admins who filed it", async () => {
    const boss = await anAdmin();
    const { lead, member } = await aTeam();
    const me = await aPerson({ name: "Reporter" });
    const result = await callTool(me, "report_colleagues", {
      person_ids: [lead.id, member.id],
      reason: "No answer for 3 days",
    });
    expect(wordsOf(result)).toContain("Lead and Member");
    expect(
      await prisma.colleagueReport.findMany({ include: { subjects: true } }),
    ).toMatchObject([
      {
        reporterId: me.id,
        reason: "No answer for 3 days",
        subjects: [{}, {}],
      },
    ]);
    expect((await noticesOf(boss.id))[0]).toContain("Reporter");
    expect(await noticesOf(member.id)).toEqual([]);
  });

  it("refuses oneself, and somebody who isn't there", async () => {
    const me = await aPerson();
    for (const id of [me.id, randomUUID()])
      expect(
        (
          await callTool(me, "report_colleagues", {
            person_ids: [id],
            reason: "Why not",
          })
        ).isError,
      ).toBe(true);
    expect(await prisma.colleagueReport.count()).toBe(0);
  });
});

describe("list_colleague_reports", () => {
  it("is everybody's for an admin, and only one's own for the rest", async () => {
    const boss = await anAdmin();
    const { lead, member } = await aTeam();
    const report = await filed(member.id, lead.id);
    expect(
      (await callTool(boss, "list_colleague_reports")).structuredContent,
    ).toMatchObject({
      open: 1,
      reports: [
        {
          id: report.id,
          status: "open",
          filed_by: { id: member.id },
          about: [{ id: lead.id, name: "Lead" }],
        },
      ],
    });
    expect(
      (await callTool(member, "list_colleague_reports")).structuredContent,
    ).toMatchObject({ total: 1, open: 1 });
    // The one it is about learns nothing, not even a count.
    expect(
      (await callTool(lead, "list_colleague_reports")).structuredContent,
    ).toMatchObject({ reports: [], total: 0, open: 0 });
  });

  it("keeps closed ones off an admin's list until asked", async () => {
    const boss = await anAdmin();
    const { lead, member } = await aTeam();
    await prisma.colleagueReport.update({
      where: { id: (await filed(member.id, lead.id)).id },
      data: { status: "DISMISSED" },
    });
    const total = async (status?: string) =>
      (await callTool(boss, "list_colleague_reports", { status }))
        .structuredContent;
    expect(await total()).toMatchObject({ total: 0 });
    expect(await total("dismissed")).toMatchObject({ total: 1 });
    expect(await total("all")).toMatchObject({ total: 1 });
  });
});

describe("set_colleague_report_status", () => {
  it("closes with a note, keeps it when the outcome changes, and loses it on reopening", async () => {
    const boss = await anAdmin();
    const { lead, member } = await aTeam();
    const { id } = await filed(member.id, lead.id);
    const set = (args: object) =>
      callTool(boss, "set_colleague_report_status", { report_id: id, ...args });
    const now = () =>
      prisma.colleagueReport.findUniqueOrThrow({ where: { id } });

    await set({ status: "actioned", note: "Spoke to them" });
    expect(await now()).toMatchObject({
      status: "ACTIONED",
      closedById: boss.id,
      resolution: "Spoke to them",
    });
    expect((await set({ status: "actioned", note: "Other" })).isError).toBe(
      true,
    );
    await set({ status: "dismissed" });
    expect(await now()).toMatchObject({
      status: "DISMISSED",
      resolution: "Spoke to them",
    });
    expect((await set({ status: "open", note: "Hm" })).isError).toBe(true);
    expect(wordsOf(await set({ status: "open" }))).toContain("Spoke to them");
    expect(await now()).toMatchObject({
      status: "OPEN",
      closedAt: null,
      resolution: null,
    });
    expect(await noticesOf(member.id)).toEqual([]);
  });

  it("is an admin's only", async () => {
    const boss = await anAdmin();
    const { lead, member } = await aTeam();
    const { id } = await filed(member.id, lead.id);
    for (const who of [lead, member])
      expect(
        (
          await callTool(who, "set_colleague_report_status", {
            report_id: id,
            status: "dismissed",
          })
        ).isError,
      ).toBe(true);
    expect(
      wordsOf(
        await callTool(boss, "set_colleague_report_status", {
          report_id: randomUUID(),
          status: "dismissed",
        }),
      ),
    ).toBe(`report_id: ${NOT_FOUND}`);
    expect(
      await prisma.colleagueReport.findUnique({ where: { id } }),
    ).toMatchObject({ status: "OPEN" });
  });
});
