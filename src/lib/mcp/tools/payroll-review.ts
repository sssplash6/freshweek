import type { AnyTool } from "@/lib/mcp/define";
import { decisions } from "@/lib/mcp/tools/payroll/decisions";
import { reviewReads } from "@/lib/mcp/tools/payroll/reads";

/** Approving, declining and paying other people's requests. Never payment details, in or out. */
export const payrollReview: AnyTool[] = [...reviewReads, ...decisions];
