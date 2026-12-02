// Fixtures for payroll tests: people, departments, a fake Freshlog, and a
// signed-in user. The test file must `vi.mock` "@/auth", "next/cache" and
// "@/lib/email" itself (vitest hoists mocks per file) — see mockServerDeps.

import { vi } from "vitest";
import { prisma } from "@/lib/prisma";
import type { HoursMentor, MissedSession, PayableSession } from "@/lib/freshlog/contract";

export async function makeUser(email: string, name: string) {
  return prisma.user.create({
    data: { email, name, approvedAt: new Date("2026-01-01T00:00:00Z") },
  });
}

export async function makeDepartment(name: string) {
  return prisma.department.create({ data: { name } });
}

export async function seat(userId: string, departmentId: string, role: "LEAD" | "MEMBER" = "MEMBER") {
  return prisma.departmentMembership.create({ data: { userId, departmentId, role } });
}

/** Sign in as `user` for the next server-action calls. */
export async function signInAs(user: { id: string; email: string | null }) {
  const { auth } = await import("@/auth");
  (auth as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
    user: { id: user.id, email: user.email },
  });
}

/** A Freshlog that answers from `mentors` (by lowercase email). */
export class FakeFreshlog {
  mentors = new Map<string, HoursMentor>();
  down = false;
  calls: string[] = [];

  install() {
    vi.stubEnv("FRESHLOG_URL", "https://freshlog.test");
    vi.stubEnv("FRESHLOG_API_SECRET", "test-secret");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string) => {
        const url = new URL(String(input));
        this.calls.push(url.pathname + url.search);
        if (this.down) return new Response("down", { status: 503 });
        if (url.pathname === "/api/payroll/v1/hours") {
          const email = url.searchParams.get("email") ?? "";
          return Response.json({
            version: 1,
            generatedAt: new Date().toISOString(),
            mentor: this.mentors.get(email) ?? null,
          });
        }
        return new Response("not found", { status: 404 });
      }),
    );
    return this;
  }

  /** Give `email` a rate from `from`, with these sessions. */
  rate(email: string, centsPerHour: number, from = "2026-12-01") {
    this.mentors.set(email, {
      email,
      name: email.split("@")[0],
      rates: [{ effectiveFrom: from, centsPerHour }],
      sessions: [],
      missed: [],
    });
    return this;
  }

  log(email: string, s: Partial<PayableSession> & { id: string; minutes: number }) {
    const m = this.mentors.get(email)!;
    const centsPerHour = s.centsPerHour ?? m.rates[m.rates.length - 1].centsPerHour;
    const session: PayableSession = {
      date: "2026-12-02",
      loggedAt: "2026-12-02T10:00:00.000Z",
      student: `Student ${s.id}`,
      program: "SAT",
      noShow: false,
      extra: false,
      disputed: false,
      ...s,
      centsPerHour,
    };
    m.sessions = [...m.sessions.filter((x) => x.id !== s.id), session].sort(
      (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id),
    );
    // Attended now, whatever it was: a session is in one list or the other.
    m.missed = m.missed.filter((x) => x.id !== s.id);
    return this;
  }

  /**
   * The student missed session `id`: Freshlog lists it apart, unpaid, and no
   * longer among the payable ones — whether it was logged that way or marked
   * missed after it had been logged as attended.
   */
  miss(email: string, s: Partial<MissedSession> & { id: string; minutes: number }) {
    const m = this.mentors.get(email)!;
    const missed: MissedSession = {
      date: "2026-12-02",
      loggedAt: "2026-12-02T10:00:00.000Z",
      student: `Student ${s.id}`,
      program: "SAT",
      extra: false,
      disputed: false,
      ...s,
    };
    m.sessions = m.sessions.filter((x) => x.id !== s.id);
    m.missed = [...m.missed.filter((x) => x.id !== s.id), missed].sort(
      (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id),
    );
    return this;
  }

  void(email: string, id: string) {
    const m = this.mentors.get(email)!;
    m.sessions = m.sessions.filter((x) => x.id !== id);
    m.missed = m.missed.filter((x) => x.id !== id);
    return this;
  }
}

/** A filing form, as PayrollForm posts it. */
export function filingForm(fields: {
  baseSalary?: number | string;
  method?: string;
  details?: Record<string, string>;
  expenses?: { label: string; amount: string }[];
  parts?: { departmentId: string; salary: string }[];
  ledgerDepartmentId?: string;
  hoursDepartmentId?: string;
}): FormData {
  const f = new FormData();
  if (fields.baseSalary !== undefined) f.set("baseSalary", String(fields.baseSalary));
  f.set("paymentMethod", fields.method ?? "CASH_UZBEKISTAN");
  for (const [k, v] of Object.entries(fields.details ?? {})) f.set(`detail_${k}`, v);
  f.set("expenses", JSON.stringify(fields.expenses ?? []));
  if (fields.parts) f.set("parts", JSON.stringify(fields.parts));
  if (fields.ledgerDepartmentId) f.set("ledgerDepartmentId", fields.ledgerDepartmentId);
  if (fields.hoursDepartmentId) f.set("hoursDepartmentId", fields.hoursDepartmentId);
  return f;
}

/** Inside December 2026's filing window (opens 29 Dec 00:00 Tashkent). */
export const DEC_WINDOW = new Date("2026-12-29T07:00:00.000Z");
/** Inside January 2027's filing window. */
export const JAN_WINDOW = new Date("2027-01-29T07:00:00.000Z");
