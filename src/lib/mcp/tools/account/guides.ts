import * as z from "zod";

import {
  ALL_GUIDES,
  canReadGuide,
  guideBySlug,
  guideDepartmentLabel,
  guideHref,
  type Guide,
} from "@/lib/guidelines";
import type { Facts } from "@/lib/mcp/context";
import {
  data,
  defineTool,
  link,
  refused,
  type AnyTool,
} from "@/lib/mcp/define";

/** Which guides open for this person: those for everybody and their own departments', or all for an admin. */
async function opensFor(facts: Facts): Promise<(guide: Guide) => boolean> {
  const viewer = {
    departments: (await facts.memberships()).map((seat) => seat.name),
    isAdmin: facts.isAdmin,
  };
  return (guide) => canReadGuide(guide, viewer);
}

const listGuides = defineTool({
  name: "list_guides",
  title: "List the guidelines",
  description:
    "The company's internal guides: what each is for, its sections, its owner and how long it is, and whether the signed-in person may open it. Some are for one department only; those are listed here, as on the website, but can_open is false for everybody else.",
  group: "account",
  keywords: "rules handbook policy",
  kind: "read",
  input: z.object({}).strict(),
  available: () => true,
  run: async ({ facts }) => {
    const opens = await opensFor(facts);
    return data({
      guides: ALL_GUIDES.map((guide) => ({
        slug: guide.slug,
        title: guide.title,
        purpose: guide.purpose,
        for_department: guideDepartmentLabel(guide),
        can_open: opens(guide),
        sections: guide.sections,
        pages: guide.pages,
        version: guide.version,
        dated: guide.dated,
        owner: guide.owner,
        approved_by: guide.approvedBy,
      })),
    });
  },
});

const readGuide = defineTool({
  name: "read_guide",
  title: "Open a guide",
  description:
    "The address of one guide's PDF, for the person to open or download while signed in to FreshWeek. The text itself is not in the answer: say so rather than guess what the guide says. Guides for one department are refused to everybody else. They are internal: not to be sent outside the team.",
  group: "account",
  kind: "read",
  input: z
    .object({
      slug: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .describe("Which guide: slug from list_guides."),
    })
    .strict(),
  available: () => true,
  run: async ({ facts }, { slug }) => {
    const guide = guideBySlug(slug);
    if (!guide)
      return refused(
        "There's no such guide. list_guides shows which there are.",
        "slug",
      );
    if (!(await opensFor(facts))(guide))
      return refused(
        `This guide is for the ${guideDepartmentLabel(guide)} department. Ask ${guide.owner?.name ?? "an admin"} if you need it.`,
      );
    return link(guideHref(guide), `${guide.title}, ${guide.pages} pages, PDF.`);
  },
});

export const guides: AnyTool[] = [listGuides, readGuide];
