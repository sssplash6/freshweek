import { notFound, redirect } from "next/navigation";
import * as z from "zod";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { auth } from "@/auth";
import {
  data,
  defineTool,
  done,
  image,
  MAX_IMAGE_BYTES,
  NOT_FOUND,
  refused,
  unsure,
  type AnyTool,
  type ToolKind,
  type ToolResult,
} from "@/lib/mcp/define";
import { idsAmong, KEEP_DAYS, sweepCalls } from "@/lib/mcp/audit";
import {
  CALLS_PER_DAY,
  CALLS_PER_MINUTE,
  forgetHits,
  take,
} from "@/lib/mcp/limits";
import {
  NOT_FINISHED,
  once,
  REPEAT_WINDOW_MS,
  repeatKey,
} from "@/lib/mcp/repeat";
import {
  LOOK_ONLY,
  MAX_ANSWER_CHARS,
  NO_CARDS,
  NOT_APPROVED,
  NOT_YOURS,
  OPEN_TO_PENDING,
  READ_FAILED,
  runTool,
  STILL_BUSY,
  WRITE_FAILED,
} from "@/lib/mcp/run";
import { endAiAccess, endGrant } from "@/lib/mcp/oauth/grants";
import { alone, ENDED, inTurn, SOMEBODY_ELSE } from "@/lib/mcp/turns";
import { prisma } from "@/lib/prisma";
import { aPerson, anEmail, callTool, contextOf, wordsOf } from "@/test/mcp";

vi.mock("@/auth", () => import("@/test/auth"));

beforeEach(() => {
  forgetHits();
  vi.restoreAllMocks();
  // The failures below are on purpose, and would fill the run's output.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

/** A tool of the test's own, around whatever it should do. */
const tool = (
  run: AnyTool["run"],
  {
    kind = "write",
    ...rest
  }: Partial<Pick<AnyTool, "available" | "idempotent">> & {
    kind?: ToolKind;
  } = {},
): AnyTool =>
  defineTool({
    name: "try_it",
    title: "Try it",
    description: "A tool for the tests of what is around every tool.",
    group: "tests",
    kind,
    available: () => true,
    ...rest,
    input: z
      .object({
        person_id: z.string().optional().describe("A person."),
        note: z.string().max(5).optional().describe("Words."),
      })
      .strict(),
    run,
  });

const A_CUID = "cm4abcdefghijklmnopqrstuv";

const calls = () => prisma.mcpCall.findMany({ orderBy: { createdAt: "asc" } });

describe("who a tool runs as", () => {
  it("is the person the connection belongs to, though nobody is signed in to the website", async () => {
    const m = await aPerson();
    const who = tool(
      async () => data({ id: (await auth())?.user?.id ?? null }),
      { kind: "read" },
    );
    expect((await callTool(m, who)).structuredContent).toEqual({ id: m.id });
    // And it ends with the call.
    expect(await auth()).toBeNull();
  });

  it("never leaks between people calling at the same time", async () => {
    const people = await Promise.all(
      Array.from({ length: 12 }, () => aPerson()),
    );
    // Asks who it is, waits for the others to get in between, and asks again.
    const who = tool(
      async () => {
        const before = (await auth())?.user?.id;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 20));
        const after = (await auth())?.user?.id;
        return data({ before, after });
      },
      { kind: "read" },
    );
    const answers = await Promise.all(
      people.map((person) => callTool(person, who)),
    );
    expect(answers.map((a) => a.structuredContent)).toEqual(
      people.map(({ id }) => ({ before: id, after: id })),
    );
  });
});

describe("what is asked before a tool runs", () => {
  it("refuses a change on a connection that may only look", async () => {
    const run = vi.fn(async () => done("Done."));
    for (const kind of ["write", "destructive"] as const) {
      const result = await callTool(
        await aPerson(),
        tool(run, { kind }),
        {},
        { write: false },
      );
      expect(wordsOf(result)).toBe(LOOK_ONLY);
      expect(result.isError).toBe(true);
    }
    expect(
      (
        await callTool(
          await aPerson(),
          tool(run, { kind: "read" }),
          {},
          { write: false },
        )
      ).isError,
    ).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("refuses a tool that is not this person's, called by name", async () => {
    const run = vi.fn(async () => done("Done."));
    expect(
      (
        await callTool(
          await aPerson(),
          tool(run, { available: async () => false }),
        )
      ).isError,
    ).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses everything but the open few to an account that isn't approved", async () => {
    const waiting = await prisma.user.create({
      data: { email: anEmail(), name: "Waiting" },
    });
    const run = vi.fn(async () => done("Done."));
    const result = await callTool(waiting, tool(run, { kind: "read" }));
    expect([result.isError, wordsOf(result)]).toEqual([true, NOT_APPROVED]);
    expect(run).not.toHaveBeenCalled();
    for (const name of OPEN_TO_PENDING)
      await callTool(waiting, { ...tool(run, { kind: "read" }), name });
    expect(run).toHaveBeenCalledTimes(OPEN_TO_PENDING.size);
    // A company address needs no approval, there as on the website.
    const colleague = await prisma.user.create({
      data: { email: "test-person@freshman.academy" },
    });
    expect(
      (await callTool(colleague, tool(run, { kind: "read" }))).isError,
    ).toBeUndefined();
  });

  it("names the argument that is wrong, and refuses one it does not know", async () => {
    const m = await aPerson();
    const run = vi.fn(async () => done("Done."));
    expect(
      wordsOf(await callTool(m, tool(run), { note: "far too long" })),
    ).toContain("note: ");
    expect(
      wordsOf(await callTool(m, tool(run), { user_id: "somebody-else" })),
    ).toContain("user_id");
    expect(
      wordsOf(await callTool(m, tool(run), { allow_repeat: "yes" })),
    ).toContain("allow_repeat");
    expect(run).not.toHaveBeenCalled();
  });
});

describe("a card number somebody typed into a note", () => {
  it("is in no answer, whichever tool gave it, and is not kept", async () => {
    const m = await aPerson();
    const card = "8600 0000 0000 0000";
    const note = `Sent back: “pay to ${card}”`;
    const run = async () => data({ notices: [{ note }] });
    for (const kind of ["read", "write"] as const) {
      const result = await callTool(m, tool(run, { kind }));
      expect(wordsOf(result)).toContain("pay to [number hidden]");
      expect(JSON.stringify(result)).not.toContain(card);
      expect(JSON.stringify(result.structuredContent)).toContain("hidden");
    }
    const [kept] = await prisma.mcpAnswer.findMany({
      where: { answer: { not: null } },
    });
    expect(kept.answer).toContain("[number hidden]");
    expect(kept.answer).not.toContain(card);
  });
});

describe("a card number among the arguments", () => {
  it("stops a change before it is made, and no looking up", async () => {
    const m = await aPerson();
    const run = vi.fn(async () => done("Done."));
    const lines = (kind: ToolKind) =>
      defineTool({
        ...tool(run, { kind }),
        input: z.object({ note: z.string().describe("Words.") }).strict(),
      });
    for (const kind of ["write", "destructive"] as const) {
      const result = await callTool(m, lines(kind), {
        note: "Pay to 8600 1234 1234 1234",
      });
      expect(wordsOf(result)).toBe(`note: ${NO_CARDS}`);
      expect(result.isError).toBe(true);
    }
    expect(run).not.toHaveBeenCalled();
    await callTool(m, lines("read"), { note: "8600 1234 1234 1234" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(await calls())).not.toContain("8600");
  });
});

describe("NUL characters, which text copied out of a PDF is full of", () => {
  it("are taken out before the tool sees them, wherever they are", async () => {
    const m = await aPerson();
    const seen: unknown[] = [];
    const keep = defineTool({
      ...tool(async () => done("Done.")),
      input: z
        .object({
          person_id: z.string().describe("A person."),
          lines: z
            .array(z.object({ words: z.string().describe("Words.") }))
            .describe("Lines."),
        })
        .strict(),
      run: async ({ user }, args) => {
        seen.push(args);
        await prisma.notification.create({
          data: {
            userId: user.id,
            type: "OTHER",
            message: args.lines[0].words,
          },
        });
        return done("Done.");
      },
    });
    const result = await callTool(m, keep, {
      person_id: "a\u0000b",
      lines: [{ words: "\u0000Salary\u0000 talk" }],
    });
    expect(wordsOf(result)).toBe("Done.");
    expect(seen).toEqual([
      { person_id: "ab", lines: [{ words: "Salary talk" }] },
    ]);
  });

  it("leave a refusal that names the field when there was nothing else", async () => {
    const m = await aPerson();
    const ask = (name: string, args: unknown) => callTool(m, name, args);
    const link = { purpose: "expense_receipt", label: "\u0000" };
    expect(wordsOf(await ask("create_upload_link", link))).toContain("label: ");
    expect(
      wordsOf(await ask("get_upload_status", { upload_id: "a\u0000b" })),
    ).toContain("no such upload");
  });
});

describe("what escapes a tool", () => {
  it("turns a redirect or a not-found into a refusal", async () => {
    const m = await aPerson();
    for (const leave of [() => redirect("/signin"), () => notFound()]) {
      const result = await callTool(
        m,
        tool(async () => leave()),
      );
      expect(result.isError).toBe(true);
      expect(wordsOf(result)).not.toContain("NEXT_");
    }
    expect((await calls()).map((c) => c.outcome)).toEqual([
      "REFUSED",
      "REFUSED",
    ]);
  });

  it("says nothing of what crashed, and that a change may have happened", async () => {
    const m = await aPerson();
    const crash = async (): Promise<ToolResult> => {
      throw new Error('SELECT secret FROM "User"');
    };
    expect(wordsOf(await callTool(m, tool(crash)))).toBe(WRITE_FAILED);
    expect(wordsOf(await callTool(m, tool(crash, { kind: "read" })))).toBe(
      READ_FAILED,
    );
    expect((await calls()).map((c) => c.outcome)).toEqual(["ERROR", "ERROR"]);
  });
});

// The staff bot tells a person "nothing was changed" for every error without the
// mark, so each way a call can end is held to it here.
describe("whether a change was made", () => {
  const UNKNOWN = { outcome: "unknown" };
  const boom = async (): Promise<ToolResult> => {
    throw new Error("boom");
  };
  const kinds = ["write", "destructive"] as const;

  it("is marked unknown when it broke off, in the words there have always been", async () => {
    const m = await aPerson();
    for (const kind of kinds) {
      for (const idempotent of [true, false]) {
        expect(await callTool(m, tool(boom, { kind, idempotent }))).toEqual({
          isError: true,
          content: [
            {
              type: "text",
              text: "Something went wrong. Nothing was changed, or it may have been: check before trying again.",
            },
          ],
          structuredContent: UNKNOWN,
        });
      }
    }
    // Looking something up changes nothing, whatever became of it.
    expect(
      (await callTool(m, tool(boom, { kind: "read" }))).structuredContent,
    ).toBeUndefined();
  });

  it("is marked for everybody who was waiting for the same one", async () => {
    const m = await aPerson();
    const run = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return boom();
    });
    const answers = await Promise.all(
      [1, 2, 3].map(() => callTool(m, tool(run))),
    );
    expect(run).toHaveBeenCalledTimes(1);
    for (const one of answers)
      expect([one.isError, one.structuredContent]).toEqual([true, UNKNOWN]);
  });

  it("is marked when a redirect got out that no gate makes, and not when a gate's did", async () => {
    const m = await aPerson();
    const after = async (to: string, kind: ToolKind = "write") =>
      (
        await callTool(
          m,
          tool(async () => redirect(to), { kind }),
        )
      ).structuredContent;
    expect(await after("/dashboard")).toEqual(UNKNOWN);
    expect(await after("/dashboard", "read")).toBeUndefined();
    expect([await after("/signin"), await after("/pending")]).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("is marked when a not-found got out, which may be of something read after the change", async () => {
    const m = await aPerson();
    const rename = tool(async () => {
      await prisma.user.update({
        where: { id: m.id },
        data: { name: "After" },
      });
      return notFound();
    });
    const result = await callTool(m, rename);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: m.id } })).name,
    ).toBe("After");
    expect([result.isError, wordsOf(result), result.structuredContent]).toEqual(
      [true, NOT_FOUND, UNKNOWN],
    );
    expect(
      (
        await callTool(
          m,
          tool(async () => notFound(), { kind: "read" }),
        )
      ).structuredContent,
    ).toBeUndefined();
  });

  // Whoever waited, or was stopped with the first, may find it was done.
  it("is marked when the same one was sent before and never finished", async () => {
    const m = await aPerson();
    await prisma.mcpAnswer.create({
      data: {
        userId: m.id,
        key: repeatKey(m.id, "try_it", {}),
        startedAt: new Date(Date.now() - 60_000),
      },
    });
    const run = vi.fn(async () => done("Done."));
    expect(await callTool(m, tool(run))).toEqual({
      isError: true,
      content: [{ type: "text", text: NOT_FINISHED }],
      structuredContent: UNKNOWN,
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("stays marked when a tool says so itself, however long its words are", async () => {
    const m = await aPerson();
    for (const words of [
      "The first half was saved.",
      "x".repeat(MAX_ANSWER_CHARS + 1),
    ]) {
      expect(
        (
          await callTool(
            m,
            tool(async () => unsure(words)),
          )
        ).structuredContent,
      ).toEqual(UNKNOWN);
    }
  });

  it("is not marked by anything that stops a call before the work, for nothing was done", async () => {
    const m = await aPerson();
    const run = vi.fn(async () => done("Done."));
    const refusals = [
      await callTool(m, tool(run), {}, { write: false }),
      await callTool(m, tool(run, { available: () => false })),
      await callTool(m, tool(run), { note: "far too long" }),
      await callTool(m, tool(run), { allow_repeat: "yes" }),
      await callTool(
        m,
        tool(async () => refused("The card is full.")),
      ),
    ];
    // Waiting for approval is asked about before the work, too.
    const waiting = await prisma.user.create({
      data: { email: anEmail(), name: "Waiting" },
    });
    refusals.push(await callTool(waiting, tool(run)));
    while (take("write", m.id));
    refusals.push(await callTool(m, tool(run)));
    for (const one of refusals)
      expect([one.isError, one.structuredContent]).toEqual([true, undefined]);
    expect(run).not.toHaveBeenCalled();
  });

  it("is never an error once it worked", async () => {
    const m = await aPerson();
    const long = await callTool(
      m,
      tool(async () => data({ rows: "x".repeat(MAX_ANSWER_CHARS) })),
    );
    expect(long.isError).toBeUndefined();
    const twice = [
      await callTool(
        m,
        tool(async () => done("Done.")),
      ),
      await callTool(
        m,
        tool(async () => done("Done.")),
      ),
    ];
    expect(twice.map((one) => one.isError)).toEqual([undefined, undefined]);
  });
});

describe("the repeat guard", () => {
  const counted = (idempotent?: boolean) => {
    const run = vi.fn(async () =>
      done(`Done, number ${run.mock.calls.length}.`),
    );
    return { run, it: tool(run, { idempotent }) };
  };

  it("answers the same call again with the first result, and says so", async () => {
    const m = await aPerson();
    const { run, it: once } = counted();
    await callTool(m, once, { person_id: "s1", note: "a" });
    // The order arguments come in is not a difference.
    const again = await callTool(m, once, { note: "a", person_id: "s1" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(again.isError).toBeUndefined();
    expect(wordsOf(again)).toContain("not done twice");
    expect(wordsOf(again)).toContain("Done, number 1.");
    expect((await calls()).map((c) => c.outcome)).toEqual(["OK", "REPEATED"]);
  });

  it("holds while the first is still running", async () => {
    const m = await aPerson();
    const run = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return done("Done.");
    });
    await Promise.all([
      callTool(m, tool(run)),
      callTool(m, tool(run)),
      callTool(m, tool(run)),
    ]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("lets through other arguments, other people, and somebody who means it", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    const { run, it: once } = counted();
    await callTool(m, once, { person_id: "s1" });
    await callTool(m, once, { person_id: "s2" });
    await callTool(other, once, { person_id: "s1" });
    await callTool(m, once, { person_id: "s1", allow_repeat: true });
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("does not hold back a second try after a refusal or a crash", async () => {
    const m = await aPerson();
    const run = vi
      .fn<() => Promise<ToolResult>>()
      .mockResolvedValueOnce(refused("Not yet."))
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(done("Done."));
    await callTool(m, tool(run));
    await callTool(m, tool(run));
    expect(wordsOf(await callTool(m, tool(run)))).toBe("Done.");
  });

  it("still knows the first one after a forced second one failed", async () => {
    const m = await aPerson();
    // After one that broke off nobody knows how it stands, so that is not called done.
    for (const [fails, words] of [
      [async () => refused("The month is closed."), "not done twice"],
      [
        async () => {
          throw new Error("boom");
        },
        "Not done now.",
      ],
    ] as const) {
      await prisma.mcpAnswer.deleteMany();
      const run = vi
        .fn<() => Promise<ToolResult>>()
        .mockResolvedValueOnce(done("Done, the first."))
        .mockImplementationOnce(fails);
      await callTool(m, tool(run));
      expect(
        (await callTool(m, tool(run), { allow_repeat: true })).isError,
      ).toBe(true);
      const again = wordsOf(await callTool(m, tool(run)));
      expect(again).toContain(words);
      expect(again).toContain("Done, the first.");
      expect(run).toHaveBeenCalledTimes(2);
    }
  });

  it("goes back past every one that failed, and to none when the first did too", async () => {
    const m = await aPerson();
    const ask = (key: string, result: ToolResult, anyway = false) =>
      once({ userId: m.id, key }, async () => result, { anyway });
    await ask("k", done("First."));
    for (const why of ["No.", "Still no."])
      expect(wordsOf((await ask("k", refused(why), true)).result)).toBe(why);
    const again = await ask("k", done("Again."));
    expect([again.repeated, wordsOf(again.result)]).toEqual([true, "First."]);

    await ask("j", refused("No."));
    await ask("j", refused("No."), true);
    expect((await ask("j", done("At last."))).repeated).toBe(false);
  });

  // An app that hears nothing sends the whole request again, and a model that
  // was told to say allow_repeat has said it in both.
  it("does one more once, however often that request is sent", async () => {
    const m = await aPerson();
    const run = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return done(`Done, number ${run.mock.calls.length}.`);
    });
    const ask = (args = {}) => callTool(m, tool(run), args);
    await ask();
    const forced = await Promise.all(
      [1, 2, 3].map(() => ask({ allow_repeat: true })),
    );
    forced.push(await ask({ allow_repeat: true }));
    expect(run).toHaveBeenCalledTimes(2);
    expect(
      forced.filter((one) => wordsOf(one).includes("not done twice")),
    ).toHaveLength(3);
    for (const one of forced) expect(wordsOf(one)).toContain("Done, number 2.");
    // Saying allow_repeat again would change nothing, so it is not suggested.
    expect(wordsOf(forced[3])).toContain("wait a minute and a half");
    expect(wordsOf(forced[3])).not.toContain("allow_repeat");
    await ask();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does one more only once the first is over, for nobody can know before that whether it worked", async () => {
    const m = await aPerson();
    const run = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return done("Done.");
    });
    const first = callTool(m, tool(run));
    await vi.waitUntil(() => run.mock.calls.length === 1, {
      interval: 1,
    });
    const early = await callTool(m, tool(run), { allow_repeat: true });
    await first;
    expect(run).toHaveBeenCalledTimes(1);
    expect(wordsOf(early)).toContain("Send allow_repeat: true only if");
    await callTool(m, tool(run), { allow_repeat: true });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("allows a third on purpose when the time is up", async () => {
    const who = { userId: (await aPerson()).id, key: "k" };
    let now = Date.now();
    const work = vi.fn(async () => done("Done."));
    const more = () => once(who, work, { anyway: true, clock: () => now });
    expect([(await more()).repeated, (await more()).repeated]).toEqual([
      false,
      true,
    ]);
    now += REPEAT_WINDOW_MS + 1;
    expect((await more()).repeated).toBe(false);
  });

  it("is not for reads or for a change that is the same done twice", async () => {
    const m = await aPerson();
    const { run, it: idempotent } = counted(true);
    await callTool(m, idempotent);
    await callTool(m, idempotent);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("ends 90 seconds after the first one worked, and leaves nothing behind", async () => {
    const who = { userId: (await aPerson()).id, key: "k" };
    let now = Date.now();
    const clock = () => now;
    const work = vi.fn(async () => done("Done."));
    await once(who, work, { clock });
    now += REPEAT_WINDOW_MS;
    expect((await once(who, work, { clock })).repeated).toBe(true);
    now += 1;
    expect((await once(who, work, { clock })).repeated).toBe(false);
    expect(work).toHaveBeenCalledTimes(2);
    expect(await prisma.mcpAnswer.count()).toBe(1);
  });

  // The app may run as several instances. Loading the module again is the
  // nearest thing to one here: it shares nothing but the database.
  it("holds between two instances, which share only the database", async () => {
    const who = { userId: (await aPerson()).id, key: "k" };
    vi.resetModules();
    const other = await import("@/lib/mcp/repeat");
    expect(other.once).not.toBe(once);
    const work = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return done("Done.", { id: "x" });
    });
    const answers = await Promise.all(
      [once, other.once, once, other.once].map((ask) => ask(who, work)),
    );
    expect(work).toHaveBeenCalledTimes(1);
    expect(answers.filter((a) => a.repeated)).toHaveLength(3);
    for (const { result } of answers)
      expect(result).toEqual(done("Done.", { id: "x" }));
    expect((await other.once(who, work)).repeated).toBe(true);
  });

  it("gives the twin that waited the same refusal, and the same failure", async () => {
    const who = { userId: (await aPerson()).id, key: "k" };
    const slowly = (end: () => ToolResult) => async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return end();
    };
    const no = vi.fn(slowly(() => refused("Not yet.")));
    const both = await Promise.all([once(who, no), once(who, no)]);
    expect(both.map(({ result }) => wordsOf(result))).toEqual([
      "Not yet.",
      "Not yet.",
    ]);
    expect(no).toHaveBeenCalledTimes(1);

    const crash = vi.fn(
      slowly(() => {
        throw new Error("boom");
      }),
    );
    const failed = await Promise.allSettled([
      once(who, crash),
      once(who, crash),
    ]);
    expect(failed.map(({ status }) => status)).toEqual([
      "rejected",
      "rejected",
    ]);
    expect(crash).toHaveBeenCalledTimes(1);
  });

  // An instance that is stopped half way leaves its row unfinished.
  it("tells the person to look when the first never finished, and forgets it in time", async () => {
    const who = { userId: (await aPerson()).id, key: "k" };
    const started = new Date();
    await prisma.mcpAnswer.create({ data: { ...who, startedAt: started } });
    const work = vi.fn(async () => done("Done."));
    const waited = await once(who, work, {
      patienceMs: 0,
      clock: () => started.getTime() + 1,
    });
    expect(waited).toMatchObject({
      repeated: true,
      result: refused(NOT_FINISHED),
    });
    // It may still be running for all anybody knows, so asking for one more
    // does not get past it either.
    const at = (ms: number, anyway = false) =>
      once(who, work, {
        anyway,
        patienceMs: 0,
        clock: () => started.getTime() + ms,
      });
    const FIVE_MINUTES = 5 * 60 * 1000;
    expect((await at(FIVE_MINUTES, true)).repeated).toBe(true);
    expect(work).not.toHaveBeenCalled();
    expect((await at(FIVE_MINUTES + 1)).repeated).toBe(false);
  });

  it("does not call a change failed because its answer could not be kept", async () => {
    const m = await aPerson();
    const result = await callTool(
      m,
      tool(async () => {
        await prisma.user.delete({ where: { id: m.id } });
        return done("Done.");
      }),
    );
    expect(wordsOf(result)).toBe("Done.");
  });

  it("tells two dates apart, and will not guess about what it can't compare", () => {
    const key = (args: unknown) => repeatKey("somebody", "try_it", args);
    const on = (day: string) => key({ when: [{ day: new Date(day) }] });
    expect(on("2026-01-01")).not.toBe(on("2026-02-02"));
    expect(on("2026-01-01")).toBe(on("2026-01-01"));
    for (const odd of [new Map(), new Set(), new File([], "x")])
      expect(() => key({ odd })).toThrow("can't compare");
    expect(key({ a: undefined, b: Object.create(null) })).toBe(key({ b: {} }));
  });

  it("keeps nothing of what was asked but a hash", async () => {
    const key = repeatKey("somebody", "try_it", { note: "sad" });
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    await callTool(
      await aPerson(),
      tool(async () => done("Done.")),
      { note: "sad" },
    );
    expect(JSON.stringify(await prisma.mcpAnswer.findMany())).not.toContain(
      "sad",
    );
  });
});

describe("one person's changes, sent all at once", () => {
  /** A record that every change reads, thinks about, and saves whole, as most tools do. */
  const record = () => {
    let saved: Record<string, string> = {};
    const change = (idempotent?: boolean) =>
      tool(
        async (_ctx, given) => {
          const read = saved;
          await new Promise((resolve) => setTimeout(resolve, 30));
          saved = { ...read, ...given };
          return done("Saved.");
        },
        { idempotent },
      );
    return { change, saved: () => saved };
  };

  it("are made one after another, so none puts back what another has just changed", async () => {
    const m = await aPerson();
    for (const idempotent of [true, false]) {
      const { change, saved } = record();
      await Promise.all([
        callTool(m, change(idempotent), { person_id: "s1" }),
        callTool(m, change(idempotent), { note: "a" }),
      ]);
      expect(saved()).toEqual({ person_id: "s1", note: "a" });
    }
  });

  // As with the repeat guard: a second loading of the modules is a second instance.
  it("wait for each other between two instances too", async () => {
    const ctx = await contextOf(await aPerson());
    const { change, saved } = record();
    const queues = globalThis as { mcpTurns?: unknown };
    const ours = queues.mcpTurns;
    vi.resetModules();
    delete queues.mcpTurns;
    const other = await import("@/lib/mcp/run");
    queues.mcpTurns = ours;
    expect(other.runTool).not.toBe(runTool);
    await Promise.all([
      runTool(change(), ctx, { person_id: "s1" }),
      other.runTool(change(), ctx, { note: "a" }),
    ]);
    expect(saved()).toEqual({ person_id: "s1", note: "a" });
  });

  it("go on after one that was refused or broke", async () => {
    const m = await aPerson();
    const answers = await Promise.all([
      callTool(
        m,
        tool(async () => refused("No.")),
        { note: "1" },
      ),
      callTool(
        m,
        tool(async () => {
          throw new Error("boom");
        }),
        { note: "2" },
      ),
      callTool(
        m,
        tool(async () => done("Done.")),
        { note: "3" },
      ),
    ]);
    expect(answers.map(wordsOf).sort()).toEqual(
      ["No.", WRITE_FAILED, "Done."].sort(),
    );
  });

  it("ask again whose the tool is when their turn comes", async () => {
    const m = await aPerson({ role: "LEAD" });
    const ctx = await contextOf(m);
    // Known before either is made, as the list of tools may have asked it.
    expect(await ctx.facts.leadOf()).toHaveLength(1);
    const step = tool(
      async () => {
        await prisma.departmentMembership.updateMany({
          where: { userId: m.id },
          data: { role: "MEMBER" },
        });
        return done("Stepped down.");
      },
      { available: async ({ facts }) => (await facts.leadOf()).length > 0 },
    );
    const answers = await Promise.all([
      runTool(step, ctx, { note: "1" }),
      runTool(step, ctx, { note: "2" }),
    ]);
    expect(answers.map(wordsOf).sort()).toEqual(
      ["Stepped down.", NOT_YOURS].sort(),
    );
  });

  it("are not made once the app was disconnected or the person turned off, however long ago they were sent", async () => {
    for (const end of [
      (userId: string, grantId: string) => endGrant(userId, grantId),
      (userId: string) => prisma.$transaction(endAiAccess(userId)),
      // The switch alone, with the connection left standing.
      (id: string) =>
        prisma.user.update({ where: { id }, data: { aiAccess: false } }),
      (id: string) => prisma.user.delete({ where: { id } }),
    ]) {
      const m = await aPerson();
      const ctx = await contextOf(m);
      let finish: (() => void) | undefined;
      const made = vi.fn();
      const step = tool(async (_ctx, { note }) => {
        made(note);
        if (note === "1")
          await new Promise<void>((resolve) => (finish = resolve));
        return done("Done.");
      });
      const first = runTool(step, ctx, { note: "1" });
      await vi.waitUntil(() => finish, { interval: 1 });
      const queued = ["2", "3"].map((note) => runTool(step, ctx, { note }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      await end(m.id, ctx.grantId);
      finish?.();
      // The one that was past its checks finishes, and says so.
      expect(wordsOf(await first)).toBe("Done.");
      for (const answer of await Promise.all(queued)) {
        expect(answer.isError).toBe(true);
        // Nothing was changed, so it must not say that something may have been.
        expect(answer.structuredContent).toBeUndefined();
      }
      expect(made.mock.calls).toEqual([["1"]]);
    }
  });

  it("go by who the person is when their turn comes, not when they asked", async () => {
    const m = await aPerson();
    vi.stubEnv("ADMIN_EMAILS", m.email!);
    const ctx = await contextOf(m);
    const step = tool(
      async () => {
        await prisma.user.update({
          where: { id: m.id },
          data: { email: anEmail() },
        });
        return done("Moved.");
      },
      { available: ({ facts }) => facts.isAdmin },
    );
    const first = runTool(step, ctx, { note: "1" });
    const second = runTool(step, ctx, { note: "2" });
    expect([await first, await second].map(wordsOf)).toEqual([
      "Moved.",
      NOT_YOURS,
    ]);
    vi.unstubAllEnvs();
  });

  it("keep nobody else waiting, and no looking up", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    let finish: (() => void) | undefined;
    const stuck = callTool(
      m,
      tool(
        () =>
          new Promise((resolve) => (finish = () => resolve(done("At last.")))),
      ),
    );
    await vi.waitUntil(() => finish, { interval: 1 });
    const quick = async () => done("Done.");
    expect(wordsOf(await callTool(other, tool(quick)))).toBe("Done.");
    const read = await callTool(m, tool(quick, { kind: "read" }));
    expect(read.isError).toBeUndefined();
    finish?.();
    expect(wordsOf(await stuck)).toBe("At last.");
  });

  it("are not started when the ones before take too long, and are not blocked for good by one that never ends", async () => {
    const { id } = await aPerson();
    const how = { late: () => "late", changed: () => true };
    void inTurn(id, () => new Promise<string>(() => {}), {
      ...how,
      turnMs: 500,
    });
    const work = vi.fn(async () => "done");
    expect(await inTurn(id, work, { ...how, waitMs: 10 })).toBe("late");
    expect(work).not.toHaveBeenCalled();
    expect(await inTurn(id, work, { ...how, waitMs: 5000, turnMs: 500 })).toBe(
      "done",
    );
  });

  it("say so when another instance has the turn and does not give it up", async () => {
    const m = await aPerson();
    await prisma.mcpAnswer.create({
      data: { key: `turn:${m.id}`, userId: m.id, startedAt: new Date() },
    });
    const work = vi.fn(async () => STILL_BUSY);
    const how = { late: () => "late", changed: () => true };
    expect(await inTurn(m.id, work, { ...how, waitMs: 250 })).toBe("late");
    expect(work).not.toHaveBeenCalled();
    // One left behind by an instance that was stopped holds nobody for long.
    expect(await inTurn(m.id, work, { ...how, turnMs: 0 })).toBe(STILL_BUSY);
  });
});

describe("two people changing the same thing at once", () => {
  it("wait for each other, and leave nothing that looks like a change of their own", async () => {
    const [a, b] = [await aPerson(), await aPerson()];
    let count = 0;
    const add = (who: string) =>
      alone(who, "fines:x", async () => {
        const read = count;
        await new Promise((resolve) => setTimeout(resolve, 30));
        count = read + 1;
        return done("Added.");
      });
    await Promise.all([add(a.id), add(b.id), add(a.id)]);
    expect(count).toBe(3);
    expect(await prisma.mcpAnswer.count()).toBe(0);
  });

  it("are not made when the app was disconnected in that wait", async () => {
    const [a, b] = [await aPerson(), await aPerson()];
    let finish: (() => void) | undefined;
    const first = alone(
      a.id,
      "x",
      () => new Promise((resolve) => (finish = () => resolve(done("Done.")))),
    );
    await vi.waitUntil(() => finish, { interval: 1 });
    const made = vi.fn();
    let waiting = false;
    const ctx = await contextOf(b);
    const second = runTool(
      tool(async ({ user }) => {
        waiting = true;
        return alone(user.id, "x", async () => {
          made();
          return done("Done.");
        });
      }),
      ctx,
      {},
    );
    await vi.waitUntil(() => waiting, { interval: 1 });
    await endGrant(b.id, ctx.grantId);
    finish?.();
    await first;
    expect(wordsOf(await second)).toBe(ENDED);
    expect(made).not.toHaveBeenCalled();
  });

  it("are told when the other takes too long", async () => {
    const [a, b] = [await aPerson(), await aPerson()];
    let finish: (() => void) | undefined;
    const first = alone(
      a.id,
      "x",
      () => new Promise((resolve) => (finish = () => resolve(done("Done.")))),
    );
    await vi.waitUntil(() => finish, { interval: 1 });
    const second = await alone(b.id, "x", async () => done("Done."), {
      waitMs: 10,
    });
    expect(wordsOf(second)).toBe(SOMEBODY_ELSE);
    finish?.();
    await first;
  });
});

describe("a call sent again after something else was changed", () => {
  const setting = (idempotent?: boolean) => {
    const state = { note: "", times: 0 };
    const set = tool(
      async (_ctx, given: { note?: string }) => {
        state.note = given.note ?? "";
        state.times++;
        return done(`It is ${state.note}.`);
      },
      { idempotent },
    );
    return { state, set };
  };

  it("is never reported as done when it may have been undone", async () => {
    for (const between of [
      "the same tool",
      "another",
      "one that is the same done twice",
    ]) {
      const m = await aPerson();
      const { state, set } = setting();
      const undo = {
        ...tool(
          async () => {
            state.note = "b";
            return done("Undone.");
          },
          { idempotent: between.startsWith("one") },
        ),
        name: "undo_it",
      };
      await callTool(m, set, { note: "a" });
      await (between === "the same tool"
        ? callTool(m, set, { note: "b" })
        : callTool(m, undo));
      const back = await callTool(m, set, { note: "a" });
      expect([back.isError, state.note], between).toEqual([true, "b"]);
      expect(wordsOf(back)).toContain("Not done now.");
      expect(wordsOf(back)).toContain("The first time it answered: It is a.");
      // And the way on that it names works.
      expect(
        wordsOf(await callTool(m, set, { note: "a", allow_repeat: true })),
      ).toBe("It is a.");
      expect(state.note).toBe("a");
    }
  });

  it("is never reported as done when what came between broke off, and may have undone it", async () => {
    for (const idempotent of [true, false]) {
      const m = await aPerson();
      const { state, set } = setting();
      const undo = {
        ...tool(
          async (): Promise<ToolResult> => {
            state.note = "b";
            throw new Error("boom");
          },
          { idempotent },
        ),
        name: "undo_it",
      };
      await callTool(m, set, { note: "a" });
      await callTool(m, undo);
      const back = await callTool(m, set, { note: "a" });
      expect([back.isError, state.note]).toEqual([true, "b"]);
      expect(wordsOf(back)).toContain("Not done now.");
    }
  });

  it("is still held back when an app sends a whole batch twice", async () => {
    const m = await aPerson();
    const { state, set } = setting();
    for (let time = 0; time < 2; time++)
      for (const note of ["a", "b"]) await callTool(m, set, { note });
    expect(state.times).toBe(2);
  });

  it("is an ordinary repeat when what came between was refused, was itself a repeat, or was somebody else's", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    const { set } = setting();
    await callTool(m, set, { note: "a" });
    await callTool(
      m,
      tool(async () => refused("No.")),
      { note: "x" },
    );
    await callTool(other, set, { note: "b" });
    for (let time = 0; time < 2; time++) {
      const again = await callTool(m, set, { note: "a" });
      expect(again.isError).toBeUndefined();
      expect(wordsOf(again)).toContain("not done twice");
      // Somebody else may have undone it, which nothing here would know.
      expect(wordsOf(again)).toContain("how it stands now");
    }
  });

  it("gets the failure of a twin it was waiting for, and is not run after it", async () => {
    const m = await aPerson();
    const run = vi.fn(async (): Promise<ToolResult> => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      throw new Error("boom");
    });
    const both = await Promise.all([
      callTool(m, tool(run)),
      callTool(m, tool(run)),
    ]);
    expect(both.map(wordsOf)).toEqual([WRITE_FAILED, WRITE_FAILED]);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("how often and how much", () => {
  it("stops a person whose app is in a loop, and nobody else", async () => {
    const [m, other] = [await aPerson(), await aPerson()];
    const ctx = await contextOf(m);
    const remove = tool(async () => done("Gone."), { kind: "destructive" });
    for (let i = 0; i < CALLS_PER_MINUTE.destructive; i++)
      await runTool(remove, ctx, { person_id: `s${i}` });
    const result = await runTool(remove, ctx, { person_id: "one more" });
    expect(result.isError).toBe(true);
    expect(wordsOf(result)).toContain("Too many calls");
    expect((await calls()).at(-1)?.outcome).toBe("LIMITED");
    expect((await callTool(other, remove)).isError).toBeUndefined();
    // Looking things up is counted apart from changing them.
    expect(
      (
        await runTool(
          tool(async () => data({}), { kind: "read" }),
          ctx,
          {},
        )
      ).isError,
    ).toBeUndefined();
  });

  it("keeps one row of a loop, however long it goes on", async () => {
    const m = await aPerson();
    const ctx = await contextOf(m);
    const remove = tool(async () => done("Gone."), { kind: "destructive" });
    for (let i = 0; i < CALLS_PER_MINUTE.destructive + 25; i++)
      await runTool(remove, ctx, { person_id: `s${i}` });
    const outcomes = (await calls()).map((c) => c.outcome);
    expect(outcomes.filter((o) => o === "LIMITED")).toHaveLength(1);
    expect(outcomes).toHaveLength(CALLS_PER_MINUTE.destructive + 1);
  });

  it("counts an attempt at a tool the connection may not use", async () => {
    const ctx = await contextOf(await aPerson(), { write: false });
    const remove = tool(async () => done("Gone."), { kind: "destructive" });
    for (let i = 0; i < CALLS_PER_MINUTE.destructive; i++)
      expect(wordsOf(await runTool(remove, ctx, {}))).toBe(LOOK_ONLY);
    expect(wordsOf(await runTool(remove, ctx, {}))).toContain("Too many calls");
  });

  it("ends the day's calls at some point", async () => {
    const m = await aPerson();
    for (let i = 0; i < CALLS_PER_DAY; i++) take("day", m.id);
    const run = vi.fn(async () => data({}));
    expect(wordsOf(await callTool(m, tool(run, { kind: "read" })))).toContain(
      "5,000 calls in a day",
    );
    expect(run).not.toHaveBeenCalled();
    expect(
      (await callTool(await aPerson(), tool(run, { kind: "read" }))).isError,
    ).toBeUndefined();
  });

  it("leaves out the structured copy when only the two together are too long", async () => {
    const m = await aPerson();
    const half = "x".repeat(MAX_ANSWER_CHARS / 2);
    const both = await callTool(
      m,
      tool(async () => data({ rows: half }), { kind: "read" }),
    );
    expect(both.isError).toBeUndefined();
    expect(both.structuredContent).toBeUndefined();
    expect(JSON.parse(wordsOf(both))).toEqual({ rows: half });
    const short = await callTool(
      m,
      tool(async () => data({ rows: "x" }), { kind: "read" }),
    );
    expect(short.structuredContent).toEqual({ rows: "x" });
  });

  it("sends a small picture and not a large one", async () => {
    const m = await aPerson();
    const picture = (bytes: number, kind: ToolKind) =>
      callTool(
        m,
        tool(async () => image(new Uint8Array(bytes), "image/png"), { kind }),
      );
    expect(wordsOf(await picture(MAX_IMAGE_BYTES, "read"))).toBe("[image/png]");
    const large = await picture(MAX_IMAGE_BYTES + 3, "read");
    expect([large.isError, wordsOf(large)]).toEqual([
      true,
      expect.stringContaining("website"),
    ]);
    expect(wordsOf(await picture(MAX_IMAGE_BYTES + 3, "write"))).toMatch(
      /^Done\./,
    );
  });

  it("refuses an answer too long to read, but never says a change that happened did not", async () => {
    const m = await aPerson();
    const long = async () => data({ rows: "x".repeat(MAX_ANSWER_CHARS) });
    const read = await callTool(m, tool(long, { kind: "read" }));
    expect(read.isError).toBe(true);
    expect(wordsOf(read)).toContain("smaller limit");
    const write = await callTool(m, tool(long));
    expect(write.isError).toBeUndefined();
    expect(wordsOf(write)).toMatch(/^Done\./);
  });
});

describe("the server's log", () => {
  it("says where a tool broke and nothing of what it was given", async () => {
    const m = await aPerson();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const secret = "a private note\n    at Aziz's own words";
    // Prisma prints the whole call, note and all, when a field is wrong.
    const invalid = tool(async () => {
      await prisma.notification.create({
        data: { message: secret, userId: 5 } as never,
      });
      return done("Done.");
    });
    const unreadable = tool(async () => done(JSON.parse(secret)));
    const mistake = tool(async () =>
      done((undefined as unknown as { name: string }).name),
    );
    for (const broken of [invalid, unreadable, mistake])
      await callTool(m, broken, { note: "sad" });
    const lines = log.mock.calls.map((line) => line.map(String).join(" "));
    expect(lines).toHaveLength(3);
    expect(lines.join("\n")).not.toMatch(/private|Aziz|sad/);
    expect(lines[0]).toContain("PrismaClientValidationError");
    expect(lines[1]).toContain("SyntaxError");
    // A mistake of our own keeps its words, which are the program's.
    expect(lines[2]).toContain("Cannot read properties of undefined");
    for (const line of lines) expect(line).toMatch(/\n\s+at /);
  });
});

describe("the record of it", () => {
  it("keeps who, what, how it went and which ids, and none of the words", async () => {
    const m = await aPerson();
    const ctx = await contextOf(m);
    await runTool(
      tool(async () => done("Done.")),
      ctx,
      { person_id: A_CUID, note: "sad" },
    );
    // Refused before it ran, and recorded all the same.
    await runTool(
      tool(async () => done("Done.")),
      ctx,
      { person_id: "aziz@example.com", note: "a secret about Aziz" },
    );
    const rows = await calls();
    expect(rows[0]).toMatchObject({
      userId: m.id,
      grantId: ctx.grantId,
      clientHost: "claude.ai",
      tool: "try_it",
      kind: "write",
      outcome: "OK",
      ids: JSON.stringify({ person_id: A_CUID }),
    });
    expect(rows[1]).toMatchObject({ outcome: "REFUSED", ids: null });
    expect(JSON.stringify(rows)).not.toMatch(/sad|secret|aziz/i);
  });

  it("keeps nothing of an argument the tool does not have, whatever it is called", async () => {
    const m = await aPerson();
    await callTool(
      m,
      tool(async () => done("Done.")),
      { person_id: A_CUID, card_id: "8600123412341234" },
    );
    expect((await calls())[0]).toMatchObject({ outcome: "REFUSED", ids: null });
  });

  it("takes for an id only what this app gives out as one", () => {
    const upload = "a-_4".repeat(10) + "xyz";
    expect(
      JSON.parse(
        idsAmong({
          person_id: A_CUID,
          upload_id: upload,
          session_ids: [A_CUID, "8600123412341234"],
        })!,
      ),
    ).toEqual({
      person_id: A_CUID,
      upload_id: upload,
      session_ids: [A_CUID],
    });
    for (const no of [
      "8600123412341234",
      "998901234567",
      "AA1234567",
      "1".repeat(43),
      "aziz1",
      `${A_CUID}x`,
      5,
      null,
    ]) {
      expect(idsAmong({ card_id: no }), String(no)).toBeNull();
    }
    expect(idsAmong({ note: A_CUID })).toBeNull();
  });

  it("goes in time: what was looked up first, what was changed later", async () => {
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const row = (kind: ToolKind, days: number) =>
      prisma.mcpCall.create({
        data: {
          tool: `${kind} ${days}`,
          kind,
          clientHost: "claude.ai",
          outcome: "OK",
          durationMs: 1,
          createdAt: new Date(now - days * day),
        },
      });
    for (const kind of ["read", "write"] as const)
      for (const days of [1, KEEP_DAYS.read + 1, KEEP_DAYS.change + 1])
        await row(kind, days);
    await sweepCalls(now);
    expect((await calls()).map((c) => c.tool).sort()).toEqual([
      "read 1",
      "write 1",
      `write ${KEEP_DAYS.read + 1}`,
    ]);
  });

  it("outlives the person", async () => {
    const m = await aPerson();
    await callTool(
      m,
      tool(async () => done("Done.")),
    );
    await prisma.user.delete({ where: { id: m.id } });
    expect((await calls())[0]).toMatchObject({
      userId: null,
      grantId: null,
      tool: "try_it",
    });
  });
});
