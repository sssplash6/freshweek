import * as z from "zod";

import type { AnyTool } from "@/lib/mcp/define";
import { ALLOW_REPEAT, ALLOW_REPEAT_SCHEMA, guarded } from "@/lib/mcp/run";

type JsonObject = Record<string, unknown>;

/** Worked out once: a list is asked for on every connection, and the tools never change while the server runs. */
const schemas = new WeakMap<AnyTool, JsonObject>();

/** What a tool takes, as the JSON Schema an app is shown. */
export function inputSchemaOf(tool: AnyTool): JsonObject {
  let schema = schemas.get(tool);
  if (!schema) {
    schema = z.toJSONSchema(tool.input, {
      target: "draft-2020-12",
      io: "input",
    }) as JsonObject;
    if (guarded(tool)) {
      schema = {
        ...schema,
        properties: {
          ...(schema.properties as JsonObject),
          [ALLOW_REPEAT]: ALLOW_REPEAT_SCHEMA,
        },
      };
    }
    schemas.set(tool, schema);
  }
  return schema;
}
