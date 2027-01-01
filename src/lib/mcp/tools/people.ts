import * as z from "zod";

import {
  data,
  defineTool,
  pageOf,
  paging,
  refused,
  siteUrl,
  type AnyTool,
} from "@/lib/mcp/define";
import { nameOf, offeredFor, PURPOSES } from "@/lib/mcp/tools/people/who";
import { prisma } from "@/lib/prisma";
import { departmentLine } from "@/lib/team";
import { searchTeam, searchTerms } from "@/lib/teamDirectory";
import { teamRoster } from "@/lib/teamRoster";

/** Finding a colleague, and the team directory. */

const search = (what: string) => z.string().trim().max(100).describe(what);

const listPeople = defineTool({
  name: "list_people",
  title: "Find who to pick",
  description:
    "Ids of the people the signed-in person may pick for one purpose, by name. The crowd differs with the purpose: assign, fine_or_bonus and department are only for admins and department leads, marketing only for the content plan. Two people can match one name: ask which, never guess. For phones and emails use list_team.",
  group: "people",
  keywords: "find colleague employee staff",
  kind: "read",
  input: z
    .object({
      purpose: z
        .enum(PURPOSES)
        .describe(
          "delegate: hand over an own goal. assign: assign a task. fine_or_bonus: give either. report: report a colleague. meeting: a meeting's attendees. marketing: content plan work. department: somebody to put in a department.",
        ),
      query: search(
        "Words from a name or a department; all of them must match. Leave out for everybody.",
      ).optional(),
      ...paging(200, 50),
    })
    .strict(),
  available: () => true,
  run: async (ctx, { purpose, query = "", limit, offset }) => {
    const offered = await offeredFor(ctx, purpose);
    if (offered === null)
      return refused(
        "There's nobody your account can pick for that on FreshWeek.",
        "purpose",
      );
    const people = await prisma.user.findMany({
      where: offered,
      orderBy: [{ name: "asc" }, { email: "asc" }],
      select: {
        id: true,
        name: true,
        email: true,
        approvedAt: true,
        memberships: {
          select: { role: true, department: { select: { name: true } } },
        },
      },
    });
    const terms = searchTerms(query);
    const matches = (row: { name: string; department: string | null }) => {
      const words = `${row.name} ${row.department ?? ""}`.toLowerCase();
      return terms.every((term) => words.includes(term));
    };
    const rows = people
      .map((one) => ({
        id: one.id,
        name: nameOf(one),
        // The directory shows no department of somebody still waiting to be let in.
        department: one.approvedAt ? departmentLine(one.memberships) : null,
        is_me: one.id === ctx.user.id,
      }))
      .filter(matches);
    const { items, ...page } = pageOf(rows, { limit, offset });
    // An empty list reads as "there is no such person", and an app then looks
    // for somebody with a name like it.
    const elsewhere =
      rows.length === 0 && terms.length > 0
        ? (await teamRoster(ctx.user.id)).filter((one) =>
            matches({ name: nameOf(one), department: one.department }),
          ).length
        : 0;
    return data(
      { people: items, ...page },
      elsewhere > 0
        ? `${elsewhere === 1 ? "Somebody" : `${elsewhere} people`} on the team ${elsewhere === 1 ? "matches" : "match"} that, but nobody the signed-in person may pick for ${purpose}. Tell them so: don't take somebody else instead.`
        : undefined,
    );
  },
});

const listTeam = defineTool({
  name: "list_team",
  title: "Team directory",
  description:
    "The company's team directory: each person's departments, whether they lead one, work email, work phone, Telegram, LinkedIn, Instagram and birthday (day and month). excel_url downloads the same people as a spreadsheet, without the social links and birthdays.",
  group: "people",
  keywords: "phone number telegram contact colleague employee staff",
  kind: "read",
  input: z
    .object({
      query: search(
        'Words to find in any field, all of which must match: "marketing lead", a handle, part of a phone number. Leave out for everybody.',
      ).optional(),
      ...paging(80, 40),
    })
    .strict(),
  available: () => true,
  run: async ({ user }, { query = "", limit, offset }) => {
    const rows = searchTeam(await teamRoster(user.id), query);
    const { items, ...page } = pageOf(rows, { limit, offset });
    return data({
      people: items.map((one) => ({
        id: one.id,
        name: one.name,
        is_me: one.isYou,
        department: one.department,
        lead: one.lead,
        email: one.email,
        work_phone: one.workPhone,
        telegram: one.telegram,
        linkedin: one.linkedin,
        instagram: one.instagram,
        birthday: one.birthdayLabel,
      })),
      ...page,
      leads: rows.filter((one) => one.lead).length,
      excel_url: siteUrl(
        query
          ? `/team/export?${new URLSearchParams({ q: query })}`
          : "/team/export",
      ),
    });
  },
});

export const people: AnyTool[] = [listPeople, listTeam];
