import type { AnyTool } from "@/lib/mcp/define";
import { colleagueTools } from "@/lib/mcp/tools/reports/colleagues";
import { dailyTools } from "@/lib/mcp/tools/reports/daily";

/** Daily reports, and the write-ups people file about each other. */
export const reports: AnyTool[] = [...dailyTools, ...colleagueTools];
