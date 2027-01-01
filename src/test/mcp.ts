import { randomUUID } from "node:crypto";

import { SCOPE } from "@/lib/mcp/config";
import { contextFor, type ToolContext } from "@/lib/mcp/context";
import type { AnyTool, ToolResult } from "@/lib/mcp/define";
import { runTool } from "@/lib/mcp/run";
import { TOOLS } from "@/lib/mcp/tools";
import { prisma } from "@/lib/prisma";
import type { User } from "@/generated/prisma/client";

/**
 * Calling a tool in a test the way an app's call reaches it: through `runTool`,
 * as a person with a real connection. A tool's own `run` skips the scope, the
 * identity, the repeat guard and the audit row, so a test that called it
 * directly would pass on a tool nobody could use.
 *
 * A file that calls actions needs the mocks they need everywhere else:
 *
 *   vi.mock("next/cache", () => ({ revalidatePath() {} }));
 *   vi.mock("@/auth", () => import("@/test/auth"));
 *
 * With the second one nobody is signed in to the website, so a tool that passes
 * passed because of who the connector said was asking. A bare `vi.fn()` in its
 * place would not know the acting person, and every action would refuse.
 */

export async function contextOf(
  user: User,
  { write = true }: { write?: boolean } = {},
): Promise<ToolContext> {
  const scopes = write ? [SCOPE.READ, SCOPE.WRITE] : [SCOPE.READ];
  const grant = await prisma.mcpGrant.create({
    data: {
      userId: user.id,
      clientId: "https://claude.ai/oauth/test",
      clientHost: "claude.ai",
      resource: "http://localhost:3000/mcp",
      scope: scopes.join(" "),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  // Read again: a test often approves or renames somebody after making them. And
  // whoever has a connection is somebody an admin turned this on for.
  const fresh = await prisma.user.update({
    where: { id: user.id },
    data: { aiAccess: true },
  });
  return contextFor({
    user: fresh,
    scopes,
    grantId: grant.id,
    clientId: grant.clientId,
    clientHost: grant.clientHost,
  });
}

/** Runs a tool as `user`. `tool` is one of the registry's by name, or a tool of the test's own. */
export async function callTool(
  user: User,
  tool: string | AnyTool,
  args: unknown = {},
  options: { write?: boolean } = {},
): Promise<ToolResult> {
  const found =
    typeof tool === "string" ? TOOLS.find((t) => t.name === tool) : tool;
  if (!found) throw new Error(`No tool called ${String(tool)}`);
  return runTool(found, await contextOf(user, options), args);
}

/** Every word of an answer, for `toContain`. */
export const wordsOf = (result: ToolResult): string =>
  result.content
    .map((part) => (part.type === "text" ? part.text : `[${part.mimeType}]`))
    .join("\n");

/**
 * Somebody who may use the site: approved, set up, and a member of a department
 * (their own, unless `departmentId` names one). An admin has turned the connector
 * on for them, unless `ai` is false.
 */
export async function aPerson({
  name = "Test Person",
  email = anEmail(),
  role = "MEMBER",
  departmentId,
  ai = true,
}: {
  name?: string;
  email?: string;
  role?: "LEAD" | "MEMBER";
  departmentId?: string;
  ai?: boolean;
} = {}): Promise<User> {
  const department = departmentId
    ? { connect: { id: departmentId } }
    : { create: { name: `Department ${randomUUID()}` } };
  return prisma.user.create({
    data: {
      email,
      name,
      workPhone: "+998 90 000 00 00",
      telegramUsername: "test_person",
      approvedAt: new Date("2026-01-01T00:00:00Z"),
      aiAccess: ai,
      memberships: { create: { role, department } },
    },
  });
}

/** An email no other test has, for a user made by hand. */
export const anEmail = () => `${randomUUID()}@test.invalid`;
