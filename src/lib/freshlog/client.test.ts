import { afterEach, describe, expect, it, vi } from "vitest";
import sample from "@/lib/freshlog/hours.sample.json";
import {
  fetchMentorHours,
  FreshlogUnavailable,
  parseHoursResponse,
  parseMentorsResponse,
} from "@/lib/freshlog/client";

// The contract test: Freshlog's own suite proves it produces this sample.
describe("the contract sample", () => {
  it("parses exactly as written", () => {
    const parsed = parseHoursResponse(sample);
    expect(parsed).toEqual(sample);
    expect(parsed.mentor!.sessions.map((s) => s.id)).toEqual(["s-dec02", "s-dec16", "s-dec20"]);
    // The one the student missed is apart, and never among the payable.
    expect(parsed.mentor!.missed.map((s) => s.id)).toEqual(["s-dec10"]);
  });
});

describe("parseHoursResponse refuses what it can't trust", () => {
  const clone = () => JSON.parse(JSON.stringify(sample));
  const cases: [string, (r: ReturnType<typeof clone>) => void][] = [
    ["a different version", (r) => (r.version = 2)],
    ["fractional minutes", (r) => (r.mentor.sessions[0].minutes = 1.5)],
    ["zero minutes", (r) => (r.mentor.sessions[0].minutes = 0)],
    ["minutes as a string", (r) => (r.mentor.sessions[0].minutes = "60")],
    ["a negative rate", (r) => (r.mentor.sessions[0].centsPerHour = -1)],
    ["an absurd rate", (r) => (r.mentor.sessions[0].centsPerHour = 100_001)],
    ["an impossible date", (r) => (r.mentor.sessions[0].date = "2026-02-31")],
    ["a duplicate session", (r) => r.mentor.sessions.push(r.mentor.sessions[0])],
    ["a session before the first rate", (r) => (r.mentor.sessions[0].date = "2026-11-30")],
    ["sessions with no rate", (r) => (r.mentor.rates = [])],
    ["a missing flag", (r) => delete r.mentor.sessions[0].disputed],
    ["an empty id", (r) => (r.mentor.sessions[0].id = "")],
    // An answer from before missed sessions were split off: billing from it
    // would pay for them.
    ["no list of missed sessions", (r) => delete r.mentor.missed],
    ["a session both payable and missed", (r) => (r.mentor.missed[0].id = r.mentor.sessions[0].id)],
    ["a missed session before the first rate", (r) => (r.mentor.missed[0].date = "2026-11-30")],
    ["a missed session with zero minutes", (r) => (r.mentor.missed[0].minutes = 0)],
    ["a missed session with no rate at all", (r) => {
      r.mentor.rates = [];
      r.mentor.sessions = [];
    }],
  ];
  for (const [name, mutate] of cases) {
    it(`refuses ${name}`, () => {
      const r = clone();
      mutate(r);
      expect(() => parseHoursResponse(r)).toThrow(FreshlogUnavailable);
    });
  }
  it("accepts an unknown mentor", () => {
    expect(parseHoursResponse({ version: 1, generatedAt: "2026-12-28T10:00:00.000Z", mentor: null }).mentor).toBeNull();
  });
});

describe("parseMentorsResponse", () => {
  it("reads the list and lowercases emails", () => {
    const r = parseMentorsResponse({
      version: 1,
      generatedAt: "2026-12-28T10:00:00.000Z",
      mentors: [{ email: "A@Freshman.Academy", name: null, centsPerHour: 2000, paidFrom: "2026-12-01", payableMinutes: 90, missedMinutes: 45 }],
    });
    expect(r.mentors[0].email).toBe("a@freshman.academy");
    expect(r.mentors[0]).toMatchObject({ payableMinutes: 90, missedMinutes: 45 });
  });

  it("refuses a list that doesn't say the missed minutes", () => {
    expect(() =>
      parseMentorsResponse({
        version: 1,
        generatedAt: "2026-12-28T10:00:00.000Z",
        mentors: [{ email: "a@freshman.academy", name: null, centsPerHour: 2000, paidFrom: "2026-12-01", payableMinutes: 90 }],
      }),
    ).toThrow(FreshlogUnavailable);
  });
});

describe("fetchMentorHours", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("sends the secret and the lowercased email", async () => {
    vi.stubEnv("FRESHLOG_URL", "https://freshlog.test");
    vi.stubEnv("FRESHLOG_API_SECRET", "s3cret");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(sample)));
    vi.stubGlobal("fetch", fetchMock);
    const mentor = await fetchMentorHours(" Mentor@Freshman.Academy ");
    expect(mentor!.sessions).toHaveLength(3);
    expect(mentor!.missed).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe("https://freshlog.test/api/payroll/v1/hours?email=mentor%40freshman.academy");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer s3cret");
  });

  it("retries a server error once, then gives up", async () => {
    vi.stubEnv("FRESHLOG_URL", "https://freshlog.test");
    vi.stubEnv("FRESHLOG_API_SECRET", "s3cret");
    const fetchMock = vi.fn(async () => new Response("down", { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(fetchMentorHours("a@b.c")).rejects.toBeInstanceOf(FreshlogUnavailable);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a refusal", async () => {
    vi.stubEnv("FRESHLOG_URL", "https://freshlog.test");
    vi.stubEnv("FRESHLOG_API_SECRET", "wrong");
    const fetchMock = vi.fn(async () => new Response("no", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchMentorHours("a@b.c")).rejects.toThrow(/HTTP 401/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses when not configured", async () => {
    vi.stubEnv("FRESHLOG_URL", "");
    await expect(fetchMentorHours("a@b.c")).rejects.toBeInstanceOf(FreshlogUnavailable);
  });
});
