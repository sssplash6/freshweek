import { describe, expect, it, vi } from "vitest";

import { findTools } from "@/lib/mcp/compact";
import { MAX_ANSWER_CHARS } from "@/lib/mcp/run";
import { TOOLS } from "@/lib/mcp/tools";
import { aPerson, contextOf, wordsOf } from "@/test/mcp";

vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("@/auth", () => import("@/test/auth"));

/** What people ask for, in the words they ask in. The tool that does it has to be among the first three. */
const REQUESTS: readonly (readonly [string, string])[] = [
  ["who was fined", "get_fines_ledger"],
  ["how much do I owe", "get_my_fines_and_bonuses"],
  ["why was I fined", "get_my_fines_and_bonuses"],
  ["phone number of a colleague", "list_team"],
  ["what do I have to do today", "get_dashboard"],
  ["what do I have to do this week", "get_dashboard"],
  ["mark salaries as paid", "confirm_payments"],
  ["mark a salary as paid", "confirm_payments"],
  ["how much will I be paid", "preview_pay_request"],
  ["submit my payroll", "submit_pay_request"],
  ["ask for my salary", "submit_pay_request"],
  ["reject a salary request", "decline_pay_request"],
  ["enter the exchange amount in som", "record_payout_figures"],
  ["who has not submitted their goals", "get_my_department_panel"],
  ["who has not submitted their goals", "admin_list_people"],
  ["who has not filed payroll", "list_not_filed"],
  ["penalize someone", "add_fine"],
  ["fine somebody 10 dollars", "add_fine"],
  ["give a reward", "add_bonus"],
  ["let a new employee in", "approve_signup"],
  ["give someone a task", "assign_tasks"],
  ["delete an employee", "delete_member_account"],
  ["take back a salary deduction", "undo_settlement"],
  ["mark who came to the Monday meeting", "set_attendance"],
  ["postpone the filming", "update_shoot"],
  ["I want to leave my team", "leave_department"],
  ["change my phone number", "update_profile"],
  ["add a goal", "add_goal"],
  ["close my week", "start_new_week"],
  ["send my weekly goals", "submit_goals"],
  ["write my daily report", "send_daily_report"],
  ["notes of the last meeting", "list_meetings"],
  ["email the meeting summary", "send_meeting_notes"],
  ["publish an Instagram post", "set_post_published"],
  ["my notifications", "list_notifications"],
  ["report a bug", "send_feedback"],
  ["complain about a colleague", "report_colleagues"],
  ["company rules", "list_guides"],
  ["who is the best performer", "admin_performance_report"],
];

async function find(args: Record<string, unknown>) {
  const tool = findTools(TOOLS);
  const result = await tool.run(
    await contextOf(await aPerson()),
    tool.input.parse(args),
  );
  return {
    words: wordsOf(result),
    ...(result.structuredContent as {
      tools: { name: string }[];
      total: number;
    }),
  };
}

describe("find_tools", () => {
  it.each(REQUESTS)("answers %j with %s", async (query, name) => {
    expect(
      (await find({ query, limit: 3 })).tools.map((tool) => tool.name),
    ).toContain(name);
  });

  it("lists everything for no question, and for one with nothing in it to go by", async () => {
    expect((await find({})).total).toBe(TOOLS.length);
    expect((await find({ query: "what can you do for me" })).total).toBe(
      TOOLS.length,
    );
  });

  it("finds a word from its start, and not inside another", async () => {
    const names = (await find({ query: "settle", limit: 25 })).tools.map(
      (tool) => tool.name,
    );
    expect(names).toContain("settle_fines");
    expect(names).toContain("undo_settlement");
    expect((await find({ query: "ettle" })).total).toBe(0);
  });

  // "Fine somebody", in Russian and in Uzbek.
  it.each(["выписать штраф сотруднику", "xodimga jarima yozish"])(
    "asks for English instead of guessing at %j",
    async (query) => {
      const { tools, total, words } = await find({ query });
      expect([tools, total]).toEqual([[], 0]);
      expect(words).toMatch(/Search in English.*payroll/);
      expect(words.length).toBeLessThan(MAX_ANSWER_CHARS / 100);
    },
  );

  it("says so when what was asked for is not here", async () => {
    expect((await find({ query: "vacation" })).total).toBe(0);
    expect((await find({ query: "request a vacation" })).words).toContain(
      'Nothing here says "vacation"',
    );
    expect((await find({ query: "add a goal" })).words).not.toContain(
      "Nothing here says",
    );
  });
});
