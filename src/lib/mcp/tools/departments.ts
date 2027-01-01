import type { AnyTool } from "@/lib/mcp/define";
import { lead } from "@/lib/mcp/tools/departments/lead";
import { signups } from "@/lib/mcp/tools/departments/signups";
import { structure } from "@/lib/mcp/tools/departments/structure";

/** Departments: who is in them, who is let in, and what their lead does. */
export const departments: AnyTool[] = [...lead, ...signups, ...structure];
