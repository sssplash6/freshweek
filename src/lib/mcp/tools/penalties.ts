import type { AnyTool } from "@/lib/mcp/define";
import { bonusTools } from "@/lib/mcp/tools/penalties/bonuses";
import { fineTools } from "@/lib/mcp/tools/penalties/fines";
import { ledgerTools } from "@/lib/mcp/tools/penalties/ledger";
import { settlementTools } from "@/lib/mcp/tools/penalties/settlements";

/** Fines and rewards: the ledger, giving one and settling one. */
export const penalties: AnyTool[] = [
  ...ledgerTools,
  ...fineTools,
  ...settlementTools,
  ...bonusTools,
];
