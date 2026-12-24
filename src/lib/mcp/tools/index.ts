import type { AnyTool } from "@/lib/mcp/define";
import { account } from "@/lib/mcp/tools/account";
import { admin } from "@/lib/mcp/tools/admin";
import { assigned } from "@/lib/mcp/tools/assigned";
import { dayTasks } from "@/lib/mcp/tools/day-tasks";
import { departments } from "@/lib/mcp/tools/departments";
import { goals } from "@/lib/mcp/tools/goals";
import { marketing } from "@/lib/mcp/tools/marketing";
import { meetings } from "@/lib/mcp/tools/meetings";
import { payrollMine } from "@/lib/mcp/tools/payroll-mine";
import { payrollReview } from "@/lib/mcp/tools/payroll-review";
import { penalties } from "@/lib/mcp/tools/penalties";
import { people } from "@/lib/mcp/tools/people";
import { profile } from "@/lib/mcp/tools/profile";
import { reports } from "@/lib/mcp/tools/reports";

/**
 * Every tool, one file per area, in the order an app is shown them. The order is
 * part of the answer: a list that came back shuffled would read as a new one.
 *
 * tools.test.ts holds each of these to the rules in define.ts.
 */
export const TOOLS: readonly AnyTool[] = [
  ...account,
  ...profile,
  ...goals,
  ...assigned,
  ...dayTasks,
  ...people,
  ...reports,
  ...meetings,
  ...penalties,
  ...departments,
  ...payrollMine,
  ...payrollReview,
  ...marketing,
  ...admin,
];
