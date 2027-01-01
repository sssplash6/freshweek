import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as z from "zod";
import { describe, expect, it, vi } from "vitest";

import { TOOLS } from "@/lib/mcp/tools";
import { ALLOW_REPEAT, guarded } from "@/lib/mcp/run";
import { inputSchemaOf } from "@/lib/mcp/schema";

vi.mock("@/auth", () => import("@/test/auth"));
vi.mock("next/cache", () => ({ revalidatePath() {} }));

/**
 * The rules every tool keeps, whoever wrote it. A model reads these words and
 * nothing else before it acts in somebody's name, so a missing description is a
 * bug and not a style point.
 */

type Json = Record<string, unknown>;

/** Every field of a schema, nested ones too, with the path to it. */
function fields(schema: Json, at = ""): { path: string; field: Json }[] {
  const own = Object.entries(
    (schema.properties as Record<string, Json> | undefined) ?? {},
  ).flatMap(([name, field]) => [
    { path: `${at}${name}`, field },
    ...fields(field, `${at}${name}.`),
  ]);
  const items = schema.items ? fields(schema.items as Json, `${at}[].`) : [];
  const options = ["anyOf", "oneOf", "allOf"].flatMap((key) =>
    ((schema[key] as Json[] | undefined) ?? []).flatMap((option) =>
      fields(option, at),
    ),
  );
  return [...own, ...items, ...options];
}

const broken = (is: (tool: (typeof TOOLS)[number]) => boolean) =>
  TOOLS.filter(is).map((tool) => tool.name);

describe("the tool registry", () => {
  it("lists every area file, so a tool nobody imported is not simply missing", () => {
    const folder = join(process.cwd(), "src/lib/mcp/tools");
    const index = readFileSync(join(folder, "index.ts"), "utf8");
    const areas = readdirSync(folder)
      .filter(
        (file) =>
          file.endsWith(".ts") &&
          !file.endsWith(".test.ts") &&
          file !== "index.ts",
      )
      .map((file) => file.replace(/\.ts$/, ""));
    // A file with no `AnyTool[]` export is a helper of an area's own.
    const listed = areas.filter((area) =>
      /export const \w+: AnyTool\[\]/.test(
        readFileSync(join(folder, `${area}.ts`), "utf8"),
      ),
    );
    // "payroll-mine" is `payrollMine` there.
    const spread = (area: string) =>
      `...${area.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())},`;
    expect(listed.filter((area) => !index.includes(spread(area)))).toEqual([]);
    expect(listed.length).toBeGreaterThanOrEqual(14);
  });

  it("has names that are valid and used once", () => {
    expect(broken((tool) => !/^[a-z][a-z0-9_]{2,63}$/.test(tool.name))).toEqual(
      [],
    );
    const names = TOOLS.map((tool) => tool.name);
    expect(names.filter((name, at) => names.indexOf(name) !== at)).toEqual([]);
  });

  it("does not use the compact address's own names", () => {
    expect(
      broken((tool) =>
        [
          "find_tools",
          "run_read_tool",
          "run_change_tool",
          "run_destructive_tool",
        ].includes(tool.name),
      ),
    ).toEqual([]);
  });

  it("has a title, a group and a description under 1000 characters on every one", () => {
    expect(
      broken(
        (tool) => !tool.title.trim() || !/^[a-z][a-z_]*$/.test(tool.group),
      ),
    ).toEqual([]);
    expect(
      broken(
        (tool) =>
          tool.description.trim().length < 20 ||
          tool.description.length >= 1000,
      ),
    ).toEqual([]);
  });

  it("writes every moment on Tashkent's clock: none is turned into text by the tool itself", () => {
    // `data` does it for a Date. Text is past helping, and "10:00Z" is read out
    // five hours early. A version is compared to the millisecond, and never read.
    const folder = join(process.cwd(), "src/lib/mcp/tools");
    const own = readdirSync(folder, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .flatMap((file) =>
        readFileSync(join(folder, file), "utf8")
          .split("\n")
          .filter(
            (line) => line.includes("toISOString") && !/\bversion:/.test(line),
          )
          .map((line) => `${file}: ${line.trim()}`),
      );
    expect(own).toEqual([]);
  });

  it("refuses an argument it does not know, instead of ignoring it", () => {
    expect(
      broken((tool) => inputSchemaOf(tool).additionalProperties !== false),
    ).toEqual([]);
  });

  it("describes every field", () => {
    const bare = TOOLS.flatMap((tool) =>
      fields(z.toJSONSchema(tool.input, { io: "input" }) as Json)
        .filter(
          ({ field }) =>
            typeof field.description !== "string" ||
            field.description.trim() === "",
        )
        .map(({ path }) => `${tool.name}.${path}`),
    );
    expect(bare).toEqual([]);
  });

  it("says idempotent only of a change, and offers allow_repeat exactly where the guard is on", () => {
    expect(
      broken((tool) => tool.kind === "read" && tool.idempotent !== undefined),
    ).toEqual([]);
    expect(broken((tool) => ALLOW_REPEAT in tool.input.shape)).toEqual([]);
    expect(
      broken(
        (tool) =>
          ALLOW_REPEAT in (inputSchemaOf(tool).properties as Json) !==
          guarded(tool),
      ),
    ).toEqual([]);
  });

  it("names a tool after what it does: nothing that sounds like a change calls itself a read", () => {
    const changes =
      /^(add|approve|archive|assign|cancel|create|delete|edit|grant|log|mark|move|reject|remove|restore|send|set|submit|update|void|withdraw)_/;
    expect(
      broken((tool) => tool.kind === "read" && changes.test(tool.name)),
    ).toEqual([]);
    expect(
      broken(
        (tool) =>
          /^(delete|remove|revoke|void)_/.test(tool.name) &&
          tool.kind !== "destructive",
      ),
    ).toEqual([]);
  });

  // Their names don't give it away, so they are named here.
  it("has the person asked every time before somebody is let in, and before what can't be taken back", () => {
    const asked = [
      "approve_signup",
      "add_department_member",
      "add_department_membership",
      "set_department_role",
      "complete_onboarding",
      "join_department",
      "send_feedback",
      "send_meeting_notes",
      "submit_pay_request",
      "confirm_payments",
    ];
    const kinds = asked.map((name) => [
      name,
      TOOLS.find((tool) => tool.name === name)?.kind,
    ]);
    expect(kinds).toEqual(asked.map((name) => [name, "destructive"]));
  });

  it("never asks for or promises bank, card or payout details, in any tool", () => {
    const money =
      /\b(iban|swift|card[ _]?(number|holder)|account[ _]?(number|holder)|holder[ _]?name|bank[ _]?name|wallet|payout[ _]?(details|method)|payment[ _]?(details|method))\b/i;
    const asked = TOOLS.flatMap((tool) =>
      fields(inputSchemaOf(tool))
        .filter(({ path }) => money.test(path.replaceAll("_", " ")))
        .map(({ path }) => `${tool.name}.${path}`),
    );
    expect(asked).toEqual([]);
  });
});
