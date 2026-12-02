// Server-only: the call FreshWeek makes to Freshlog for a mentor's payable
// hours (the contract is ./contract.ts). Every field is checked before use —
// this is money, and a malformed answer must refuse, never bill.
//
// Missed sessions arrive in a list of their own (`missed`) and are not paid
// for now. The list is REQUIRED: an answer without it comes from a Freshlog
// that still sends missed sessions among the payable ones, and billing from
// it would pay for them — so it is refused, like anything else unreadable.
//
// Configured by two env vars; with either unset the feature is OFF and payroll
// behaves exactly as it did before (everyone types their own base salary):
//
//   FRESHLOG_URL         e.g. https://www.freshlog.net
//   FRESHLOG_API_SECRET  the same value as Freshlog's PAYROLL_API_SECRET

import type {
  HoursMentor,
  HoursResponse,
  MentorSummary,
  MentorsResponse,
  MissedSession,
  PayRate,
  PayableSession,
} from "@/lib/freshlog/contract";

export function freshlogConfigured(): boolean {
  return !!process.env.FRESHLOG_URL && !!process.env.FRESHLOG_API_SECRET;
}

/** Freshlog couldn't be asked, or its answer can't be trusted. */
export class FreshlogUnavailable extends Error {}

const TIMEOUT_MS = 8_000;

async function get(path: string): Promise<unknown> {
  const base = process.env.FRESHLOG_URL;
  const secret = process.env.FRESHLOG_API_SECRET;
  if (!base || !secret) throw new FreshlogUnavailable("Freshlog isn't connected.");
  const url = new URL(path, base.endsWith("/") ? base : `${base}/`);

  let lastError: unknown = null;
  // One retry, for a cold start or a dropped connection. Reads only, so safe.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { authorization: `Bearer ${secret}`, accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status >= 500) {
        lastError = new Error(`HTTP ${res.status}`);
        continue;
      }
      if (!res.ok) {
        // 401/400 won't fix themselves on a retry.
        throw new FreshlogUnavailable(
          res.status === 401
            ? "Freshlog didn't accept FreshWeek's key (HTTP 401), so the connection needs fixing by an admin."
            : `Freshlog refused the request (HTTP ${res.status}).`,
        );
      }
      return await res.json();
    } catch (e) {
      if (e instanceof FreshlogUnavailable) throw e;
      lastError = e;
    }
  }
  console.error("[freshlog] request failed", path.split("?")[0], lastError);
  throw new FreshlogUnavailable("Couldn't reach Freshlog.");
}

/** One mentor's rates, payable sessions and missed ones; `null` = no Freshlog account. */
export async function fetchMentorHours(email: string): Promise<HoursMentor | null> {
  const raw = await get(`api/payroll/v1/hours?email=${encodeURIComponent(email.trim().toLowerCase())}`);
  return parseHoursResponse(raw).mentor;
}

/** Every Freshlog mentor with a rate. */
export async function fetchRatedMentors(): Promise<MentorSummary[]> {
  return parseMentorsResponse(await get("api/payroll/v1/mentors")).mentors;
}

// ----- Validation -----

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function bad(what: string): never {
  throw new FreshlogUnavailable(`Freshlog sent an answer FreshWeek can't read (${what}).`);
}

function obj(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) bad(what);
  return v as Record<string, unknown>;
}
function str(v: unknown, what: string): string {
  if (typeof v !== "string") bad(what);
  return v;
}
function day(v: unknown, what: string): string {
  const s = str(v, what);
  if (!DAY.test(s) || new Date(`${s}T00:00:00.000Z`).toISOString().slice(0, 10) !== s) bad(what);
  return s;
}
function instant(v: unknown, what: string): string {
  const s = str(v, what);
  if (Number.isNaN(Date.parse(s))) bad(what);
  return s;
}
function int(v: unknown, what: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) bad(what);
  return v;
}
function bool(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") bad(what);
  return v;
}
function arr(v: unknown, what: string): unknown[] {
  if (!Array.isArray(v)) bad(what);
  return v;
}

/** $1,000/h — anything above is a typo, and refusing beats paying it. */
const MAX_CENTS_PER_HOUR = 100_000;
/** One session is a day at most. */
const MAX_SESSION_MINUTES = 24 * 60;

function parseRate(v: unknown): PayRate {
  const r = obj(v, "rate");
  return {
    effectiveFrom: day(r.effectiveFrom, "rate date"),
    centsPerHour: int(r.centsPerHour, "rate", 0, MAX_CENTS_PER_HOUR),
  };
}

function parseSession(v: unknown): PayableSession {
  const s = obj(v, "session");
  return {
    id: str(s.id, "session id") || bad("session id"),
    date: day(s.date, "session date"),
    loggedAt: instant(s.loggedAt, "session logged time"),
    minutes: int(s.minutes, "session length", 1, MAX_SESSION_MINUTES),
    centsPerHour: int(s.centsPerHour, "session rate", 0, MAX_CENTS_PER_HOUR),
    student: str(s.student, "student").slice(0, 200),
    program: str(s.program, "program").slice(0, 200),
    noShow: bool(s.noShow, "no-show"),
    extra: bool(s.extra, "extra"),
    disputed: bool(s.disputed, "disputed"),
  };
}

function parseMissed(v: unknown): MissedSession {
  const s = obj(v, "missed session");
  return {
    id: str(s.id, "missed session id") || bad("missed session id"),
    date: day(s.date, "missed session date"),
    loggedAt: instant(s.loggedAt, "missed session logged time"),
    minutes: int(s.minutes, "missed session length", 1, MAX_SESSION_MINUTES),
    student: str(s.student, "student").slice(0, 200),
    program: str(s.program, "program").slice(0, 200),
    extra: bool(s.extra, "extra"),
    disputed: bool(s.disputed, "disputed"),
  };
}

export function parseHoursResponse(raw: unknown): HoursResponse {
  const r = obj(raw, "response");
  if (r.version !== 1) bad("version");
  const generatedAt = instant(r.generatedAt, "generatedAt");
  if (r.mentor === null) return { version: 1, generatedAt, mentor: null };
  const m = obj(r.mentor, "mentor");
  const rates = arr(m.rates, "rates").map(parseRate);
  const sessions = arr(m.sessions, "sessions").map(parseSession);
  const missed = arr(m.missed, "missed sessions").map(parseMissed);
  // One id, one place: a session both payable and missed would be billed
  // while the card called it unpaid.
  const ids = new Set([...sessions, ...missed].map((s) => s.id));
  if (ids.size !== sessions.length + missed.length) bad("a session listed twice");
  if (rates.length === 0 && sessions.length + missed.length > 0) bad("sessions without a rate");
  if (rates.length > 0) {
    const from = rates[0].effectiveFrom;
    if ([...sessions, ...missed].some((s) => s.date < from)) bad("a session before the first rate");
  }
  return {
    version: 1,
    generatedAt,
    mentor: {
      email: str(m.email, "email").toLowerCase(),
      name: m.name === null ? null : str(m.name, "name"),
      rates,
      sessions,
      missed,
    },
  };
}

export function parseMentorsResponse(raw: unknown): MentorsResponse {
  const r = obj(raw, "response");
  if (r.version !== 1) bad("version");
  return {
    version: 1,
    generatedAt: instant(r.generatedAt, "generatedAt"),
    mentors: arr(r.mentors, "mentors").map((v) => {
      const m = obj(v, "mentor");
      return {
        email: str(m.email, "email").toLowerCase(),
        name: m.name === null ? null : str(m.name, "name"),
        centsPerHour: int(m.centsPerHour, "rate", 0, MAX_CENTS_PER_HOUR),
        paidFrom: day(m.paidFrom, "paid from"),
        payableMinutes: int(m.payableMinutes, "minutes", 0, Number.MAX_SAFE_INTEGER),
        missedMinutes: int(m.missedMinutes, "missed minutes", 0, Number.MAX_SAFE_INTEGER),
      };
    }),
  };
}
