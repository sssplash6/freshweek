import { beforeEach, describe, expect, it, vi } from "vitest";

import { keepUpload, withUpload } from "@/lib/mcp/uploads";
import { done, refused } from "@/lib/mcp/define";
import { sniffFileType } from "@/lib/mcp/file-type";
import { forgetHits } from "@/lib/mcp/limits";
import { prisma } from "@/lib/prisma";
import { aPerson, callTool, wordsOf } from "@/test/mcp";

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));
beforeEach(() => {
  forgetHits();
});

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
]);
const PDF = new TextEncoder().encode("%PDF-1.7 test");
const png = () => new Blob([PNG], { type: "image/png" });

const notify = (userId: string, message: string, readAt: Date | null = null) =>
  prisma.notification.create({
    data: { userId, type: "TASK_ASSIGNED", message, readAt },
  });

describe("get_me", () => {
  it("is the person whose connection it is, and where they sit", async () => {
    const m = await aPerson({ role: "LEAD" });
    const seat = await prisma.departmentMembership.findFirstOrThrow({
      where: { userId: m.id },
      include: { department: true },
    });
    await notify(m.id, "One");
    expect((await callTool(m, "get_me")).structuredContent).toMatchObject({
      id: m.id,
      name: "Test Person",
      email: m.email,
      approved: true,
      finished_setting_up: true,
      departments: [
        {
          id: seat.departmentId,
          name: seat.department.name,
          role: "lead",
          mini_department: false,
        },
      ],
      admin: false,
      finance: false,
      unread_notifications: 1,
    });
  });

  it("says nothing of how they are paid", async () => {
    const m = await aPerson();
    const at = new Date();
    const period = {
      year: 2026,
      month: 12,
      startsAt: at,
      endsAt: at,
      filingOpensAt: at,
      filingClosesAt: at,
      remindAt: at,
    };
    await prisma.payrollSubmission.create({
      data: {
        user: { connect: { id: m.id } },
        period: { create: period },
        baseSalary: 1,
        netTotal: 1,
        paymentMethod: "WISE_USD",
        paymentDetails: { email: "private@test.invalid" },
      },
    });
    const said = JSON.stringify(await callTool(m, "get_me"));
    expect(said).not.toMatch(/private|wise/i);
  });
});

describe("notifications", () => {
  it("lists one's own and nobody else's, a page at a time, and marks nothing read", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    for (const message of ["One", "Two", "Three"]) await notify(m.id, message);
    await notify(m.id, "Old news", new Date());
    await notify(other.id, "Not yours");

    const first = (await callTool(m, "list_notifications", { limit: 3 }))
      .structuredContent!;
    expect(first).toMatchObject({ total: 4, next_offset: 3, unread: 3 });
    const second = (
      await callTool(m, "list_notifications", { limit: 3, offset: 3 })
    ).structuredContent!;
    expect(second.notifications).toHaveLength(1);
    expect(second.next_offset).toBeNull();
    const unread = (
      await callTool(m, "list_notifications", { unread_only: true })
    ).structuredContent!;
    expect(unread.total).toBe(3);
    expect(JSON.stringify([first, second, unread])).not.toContain("Not yours");
    expect(
      await prisma.notification.count({
        where: { userId: m.id, readAt: null },
      }),
    ).toBe(3);
  });

  it("reaches as far back as the website, and says so", async () => {
    const m = await aPerson();
    await prisma.notification.createMany({
      data: Array.from({ length: 201 }, (_, n) => ({
        userId: m.id,
        type: "OTHER" as const,
        message: `Number ${n}`,
      })),
    });
    const result = await callTool(m, "list_notifications", { limit: 1 });
    expect(result.structuredContent).toMatchObject({ total: 200, unread: 201 });
    expect(wordsOf(result)).toContain("older ones");
  });

  it("marks one's own read, and leaves everybody else's", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    await notify(m.id, "One");
    await notify(other.id, "Theirs");
    expect(wordsOf(await callTool(m, "mark_all_notifications_read"))).toBe(
      "Marked 1 notification read.",
    );
    expect(wordsOf(await callTool(m, "mark_all_notifications_read"))).toBe(
      "There was nothing unread.",
    );
    expect(
      await prisma.notification.count({
        where: { userId: other.id, readAt: null },
      }),
    ).toBe(1);
  });
});

describe("uploads", () => {
  const link = async (
    user: Awaited<ReturnType<typeof aPerson>>,
    purpose = "expense_receipt",
    label = "Taxi receipt",
  ) =>
    (await callTool(user, "create_upload_link", { purpose, label }))
      .structuredContent as { upload_id: string; url: string };
  const statusOf = async (
    user: Awaited<ReturnType<typeof aPerson>>,
    upload_id: string,
  ) =>
    (await callTool(user, "get_upload_status", { upload_id })).structuredContent
      ?.status;

  it("goes from waiting to ready to used, and is used once", async () => {
    const m = await aPerson();
    const { upload_id, url } = await link(m);
    expect(url).toMatch(new RegExp(`/connect/upload/${upload_id}$`));
    expect(await statusOf(m, upload_id)).toBe("waiting");
    expect(
      (
        await withUpload(m.id, upload_id, "expense_receipt", async () =>
          done("Never"),
        )
      ).isError,
    ).toBe(true);

    expect(await keepUpload(m.id, upload_id, png())).toEqual({ ok: true });
    expect(await statusOf(m, upload_id)).toBe("ready");

    let got: File | undefined;
    const result = await withUpload(
      m.id,
      upload_id,
      "expense_receipt",
      async (file) => {
        got = file;
        return done("Saved.");
      },
    );
    expect(result.isError).toBeUndefined();
    expect([got?.type, got?.name]).toEqual(["image/png", "Taxi receipt.png"]);
    expect(new Uint8Array(await got!.arrayBuffer())).toEqual(PNG);
    expect(await statusOf(m, upload_id)).toBe("used");
    expect(
      (await prisma.mcpUpload.findUniqueOrThrow({ where: { id: upload_id } }))
        .bytes,
    ).toBeNull();
    expect(
      (
        await withUpload(m.id, upload_id, "expense_receipt", async () =>
          done("Twice"),
        )
      ).isError,
    ).toBe(true);
    expect((await keepUpload(m.id, upload_id, png())).ok).toBe(false);
  });

  it("gives the file back when the tool that took it refused or crashed", async () => {
    const m = await aPerson();
    const { upload_id } = await link(m);
    await keepUpload(m.id, upload_id, png());
    await withUpload(m.id, upload_id, "expense_receipt", async () =>
      refused("The month is closed."),
    );
    expect(await statusOf(m, upload_id)).toBe("ready");
    await expect(
      withUpload(m.id, upload_id, "expense_receipt", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await statusOf(m, upload_id)).toBe("ready");
  });

  it("is spent by one of two calls at the same moment", async () => {
    const m = await aPerson();
    const { upload_id } = await link(m);
    await keepUpload(m.id, upload_id, png());
    const work = vi.fn(async () => done("Saved."));
    await Promise.all(
      [1, 2].map(() => withUpload(m.id, upload_id, "expense_receipt", work)),
    );
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("is one person's: to anybody else it is a link that does not exist", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    const { upload_id } = await link(m);
    const theirs = wordsOf(
      await callTool(other, "get_upload_status", { upload_id }),
    );
    expect(theirs).toBe(
      wordsOf(
        await callTool(other, "get_upload_status", {
          upload_id: "no-such-upload",
        }),
      ),
    );
    expect((await keepUpload(other.id, upload_id, png())).ok).toBe(false);
    await keepUpload(m.id, upload_id, png());
    expect(
      (
        await withUpload(other.id, upload_id, "expense_receipt", async () =>
          done("Taken"),
        )
      ).isError,
    ).toBe(true);
  });

  it("refuses the wrong purpose, a file of another kind, one too large, and a link that ran out", async () => {
    const m = await aPerson();
    const { upload_id } = await link(m, "meeting_pdf");
    // What it is, not what it says it is.
    for (const wrong of [
      new Blob(["<svg/>"], { type: "application/pdf" }),
      png(),
    ]) {
      expect(await keepUpload(m.id, upload_id, wrong)).toEqual({
        ok: false,
        error: "That file isn't a PDF.",
      });
    }
    expect(
      await keepUpload(
        m.id,
        upload_id,
        new Blob([PDF, new Uint8Array(8 * 1024 * 1024)]),
      ),
    ).toEqual({ ok: false, error: "That file is over 8 MB." });
    expect(await keepUpload(m.id, upload_id, new Blob([PDF]))).toEqual({
      ok: true,
    });
    expect(
      (
        await withUpload(m.id, upload_id, "expense_receipt", async () =>
          done("No"),
        )
      ).isError,
    ).toBe(true);
    const later = new Date(Date.now() + 31 * 60 * 1000);
    expect(
      (
        await withUpload(
          m.id,
          upload_id,
          "meeting_pdf",
          async () => done("No"),
          later,
        )
      ).isError,
    ).toBe(true);
  });

  it("knows each kind of receipt by its first bytes", () => {
    const text = (words: string) => new TextEncoder().encode(words);
    const kinds: [Uint8Array, string | null][] = [
      [PDF, "application/pdf"],
      [PNG, "image/png"],
      [new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg"],
      [text("RIFF1234WEBPVP8 "), "image/webp"],
      [text("\0\0\0\u0018ftypheic\0\0\0\0"), "image/heic"],
      [text("\0\0\0\u0018ftypmp42\0\0\0\0"), null],
      [text("<html>"), null],
      [new Uint8Array(), null],
    ];
    for (const [bytes, type] of kinds) expect(sniffFileType(bytes)).toBe(type);
  });

  it("names the file after its label, in letters no folder minds", async () => {
    const m = await aPerson();
    const nameOf = async (label: string) => {
      const { upload_id } = await link(m, "expense_receipt", label);
      await keepUpload(m.id, upload_id, png());
      let name = "";
      await withUpload(
        m.id,
        upload_id,
        "expense_receipt",
        async (file) => ((name = file.name), done("Saved.")),
      );
      return name;
    };
    expect(await nameOf('../../etc/"pass"\nwd')).toBe("etc pass wd.png");
    expect(await nameOf("Чек за такси 12.12")).toBe("Чек за такси 12.12.png");
    expect(await nameOf("///")).toBe("upload.png");
  });

  it("gives a new link for the same words once the last one has its picture or was used", async () => {
    const m = await aPerson();
    const first = await link(m);
    expect((await link(m)).upload_id).toBe(first.upload_id);
    await keepUpload(m.id, first.upload_id, png());
    const second = await link(m);
    expect(second.upload_id).not.toBe(first.upload_id);
    await keepUpload(m.id, second.upload_id, png());
    await withUpload(m.id, second.upload_id, "expense_receipt", async () =>
      done("Saved."),
    );
    const third = await link(m);
    expect([first.upload_id, second.upload_id]).not.toContain(third.upload_id);
    expect(await statusOf(m, third.upload_id)).toBe("waiting");
    // The first is still there to be used: asking again took nothing away.
    expect(await statusOf(m, first.upload_id)).toBe("ready");
  });

  it("makes a second link for a second picture, and not for the same request sent twice", async () => {
    const m = await aPerson();
    const [a, b] = [
      await link(m, "expense_receipt", "Front"),
      await link(m, "expense_receipt", "Back"),
    ];
    expect(a.upload_id).not.toBe(b.upload_id);
    await callTool(m, "create_upload_link", {
      purpose: "expense_receipt",
      label: "Front",
    });
    expect(await prisma.mcpUpload.count({ where: { userId: m.id } })).toBe(2);
  });
});
