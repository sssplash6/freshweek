import type { AnyTool } from "@/lib/mcp/define";
import { change } from "@/lib/mcp/tools/goals/change";
import { look } from "@/lib/mcp/tools/goals/look";
import { periods } from "@/lib/mcp/tools/goals/periods";

/** Weekly and monthly goals: seeing them, changing them, submitting them and closing the week. All of it is the signed-in person's own. */
export const goals: AnyTool[] = [...look, ...change, ...periods];
