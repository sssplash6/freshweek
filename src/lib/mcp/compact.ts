import * as z from "zod";

import type { ToolContext } from "@/lib/mcp/context";
import {
  data,
  defineTool,
  refused,
  type AnyTool,
  type ToolKind,
  type ToolResult,
} from "@/lib/mcp/define";
import { runTool } from "@/lib/mcp/run";
import { inputSchemaOf } from "@/lib/mcp/schema";
import { TOOLS } from "@/lib/mcp/tools";

/**
 * The compact address: the same tools behind four.
 *
 * An app that copes badly with two hundred tools is shown one that finds a tool
 * and three that run one. There are three and not one because the kind is what
 * an app asks its person about: a single "run anything" would have to be marked
 * destructive, and every question would come with a warning.
 *
 * `find_tools` is a tool like any other. The three runners are not run through
 * `runTool` themselves: they hand the call to it, so what is counted, guarded
 * and recorded is the tool that did the work, under its own name.
 */

const RUNNER: Record<ToolKind, string> = {
  read: "run_read_tool",
  write: "run_change_tool",
  destructive: "run_destructive_tool",
};

/**
 * How much of the tools one answer describes, in characters of their JSON. An
 * answer holds it twice, as text and as an object, and has to stay under
 * MAX_ANSWER_CHARS with both.
 */
const PAGE_CHARS = 16_000;

/** `tools` are the ones this person has on this connection, already narrowed. */
export function findTools(tools: readonly AnyTool[]): AnyTool {
  const groups = [...new Set(tools.map((tool) => tool.group))];
  return defineTool({
    name: "find_tools",
    title: "Find a tool",
    description: `Finds what this connector can do. Start here: search by what you want done ("add a goal", "who was fined") or list a group, then call the tool named in run_with, passing its name and its arguments. Groups: ${groups.join(", ")}.`,
    group: "tools",
    kind: "read",
    input: z
      .object({
        query: z
          .string()
          .trim()
          .max(200)
          .optional()
          .describe("Words for what you want to do. Leave out to list."),
        group: z
          .string()
          .trim()
          .max(40)
          .optional()
          .describe("Only this group."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe(
            "How many to return, 1 to 25. Fewer come back when their descriptions are long.",
          ),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("How many to skip, to read on from an earlier answer."),
      })
      .strict(),
    available: () => true,
    run: async (_ctx, { query, group, limit, offset }) => {
      const found = ranked(
        group
          ? tools.filter((tool) => tool.group === group.toLowerCase())
          : tools,
        query ?? "",
      );
      const page: ReturnType<typeof described>[] = [];
      let chars = 0;
      for (const tool of found.slice(offset, offset + limit)) {
        const one = described(tool);
        chars += JSON.stringify(one).length;
        // One always comes back, or reading on would never end.
        if (page.length > 0 && chars > PAGE_CHARS) break;
        page.push(one);
      }
      const end = offset + page.length;
      return data({
        tools: page,
        total: found.length,
        next_offset: page.length > 0 && end < found.length ? end : null,
      });
    },
  });
}

const described = (tool: AnyTool) => ({
  name: tool.name,
  title: tool.title,
  group: tool.group,
  description: tool.description,
  run_with: RUNNER[tool.kind],
  arguments: inputSchemaOf(tool),
});

/** Best match first; a word in the name or title counts for more than one in the description. */
function ranked(tools: readonly AnyTool[], query: string): AnyTool[] {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1);
  if (words.length === 0) return [...tools];
  return tools
    .map((tool, at) => {
      const name =
        `${tool.name.replaceAll("_", " ")} ${tool.title}`.toLowerCase();
      const rest = `${tool.group} ${tool.description}`.toLowerCase();
      // "goals" should find "goal", and the other way round.
      const stem = (word: string) =>
        word.length > 3 ? word.replace(/s$/, "") : word;
      const score = words.reduce(
        (sum, word) =>
          sum +
          (name.includes(stem(word)) ? 3 : 0) +
          (rest.includes(stem(word)) ? 1 : 0),
        0,
      );
      return { tool, at, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .map(({ tool }) => tool);
}

export type Runner = {
  name: string;
  title: string;
  description: string;
  kind: ToolKind;
  run: (ctx: ToolContext, given: unknown) => Promise<ToolResult>;
};

const RUNNER_WORDS: Record<ToolKind, { title: string; description: string }> = {
  read: {
    title: "Run a tool that looks something up",
    description:
      "Runs one of the tools find_tools marks run_with: run_read_tool. It changes nothing.",
  },
  write: {
    title: "Run a tool that makes a change",
    description:
      "Runs one of the tools find_tools marks run_with: run_change_tool. It changes something in the person's name, and may email or notify others: the tool's own description says what.",
  },
  destructive: {
    title: "Run a tool that deletes or can't be undone",
    description:
      "Runs one of the tools find_tools marks run_with: run_destructive_tool. These delete, revoke, replace or move money. Tell the person exactly what will happen, with names and amounts, and go on only when they say so.",
  },
};

export const RUNNER_INPUT = {
  type: "object",
  properties: {
    name: { type: "string", description: "The tool's name, from find_tools." },
    arguments: {
      type: "object",
      description:
        "The tool's own arguments, as find_tools describes them. Leave out when it takes none.",
      additionalProperties: true,
    },
  },
  required: ["name"],
  additionalProperties: false,
} as const;

/**
 * One runner for each kind. A name is looked for among everybody's tools and not
 * only this person's: `runTool` asks whose it is, and an attempt at a tool that
 * is not theirs has to reach it to be counted and recorded.
 */
export function runners(kinds: readonly ToolKind[]): Runner[] {
  return kinds.map((kind) => ({
    name: RUNNER[kind],
    ...RUNNER_WORDS[kind],
    kind,
    run: async (ctx, given) => {
      const { name, arguments: args } = (given ?? {}) as {
        name?: unknown;
        arguments?: unknown;
      };
      const tool = TOOLS.find((one) => one.name === name);
      if (!tool)
        return refused(
          "There's no tool with that name. Look for it with find_tools.",
          "name",
        );
      // The kind is what the person was asked about, so a deletion cannot be sent
      // through the runner that says it changes nothing.
      const wrongWay =
        tool.kind === kind
          ? undefined
          : `name: ${tool.name} runs with ${RUNNER[tool.kind]}, not ${RUNNER[kind]}.`;
      return runTool(tool, ctx, readable(args), { wrongWay });
    },
  }));
}

/** Some apps write a nested object as its JSON. Read it; anything else is the tool's own check to refuse. */
function readable(args: unknown): unknown {
  if (typeof args !== "string") return args;
  if (args.trim() === "") return {};
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}
