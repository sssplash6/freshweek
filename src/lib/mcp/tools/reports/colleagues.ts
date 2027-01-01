import * as z from "zod";

import { reportColleagues, setReportStatus } from "@/app/penalties/actions";
import {
  colleagueReports,
  REPORTS_SHOWN,
} from "@/app/penalties/colleagueReports";
import {
  data,
  defineTool,
  done,
  fromThrowing,
  id,
  NOT_FOUND,
  pageOf,
  paging,
  refused,
  type AnyTool,
} from "@/lib/mcp/define";
import { nameOf, namesOf, pick } from "@/lib/mcp/tools/people/who";
import { prisma } from "@/lib/prisma";
import type { ColleagueReportStatus } from "@/generated/prisma/enums";

/** Reports about colleagues: filing one, following one's own, and the admins' desk. */

const STATUS = {
  open: "OPEN",
  actioned: "ACTIONED",
  dismissed: "DISMISSED",
} as const satisfies Record<string, ColleagueReportStatus>;
const WORD = { OPEN: "open", ACTIONED: "actioned", DISMISSED: "dismissed" };

const report = defineTool({
  name: "report_colleagues",
  title: "Report a colleague",
  description:
    "Files one report about one or more colleagues with the admin team, for example for not answering in 2 business days. It is not anonymous: every admin is notified with the signed-in person's name, the names reported and the reason. It can't be edited or withdrawn, so confirm the names and the words first.",
  group: "reports",
  keywords: "complain complaint",
  kind: "destructive",
  input: z
    .object({
      person_ids: z
        .array(id("A colleague."))
        .min(1)
        .max(100)
        .describe("Who it is about, from list_people with purpose report."),
      reason: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .describe("What happened, in the person's own words."),
    })
    .strict(),
  available: () => true,
  run: async (ctx, { person_ids, reason }) => {
    if (person_ids.includes(ctx.user.id))
      return refused("You can't report yourself.", "person_ids");
    const people = await pick(ctx, "report", person_ids);
    if (!people) return refused(NOT_FOUND, "person_ids");
    return fromThrowing(
      () =>
        reportColleagues(
          reason,
          people.map((one) => one.id),
        ),
      {
        refusals: ["Colleague not found."],
        worked: `Reported ${namesOf(people)} to the admins, who were notified with your name.`,
      },
    );
  },
});

const listReports = defineTool({
  name: "list_colleague_reports",
  title: "Colleague reports",
  description: `Reports filed about colleagues, newest first, with what became of each. An admin sees everybody's, the open ones unless told otherwise; anybody else only the ones they filed themselves. Never tell a person that somebody reported them: the site doesn't. It reaches back over the latest ${REPORTS_SHOWN}.`,
  group: "reports",
  kind: "read",
  input: z
    .object({
      status: z
        .enum(["open", "actioned", "dismissed", "all"])
        .optional()
        .describe(
          "Leave out for open ones as an admin, all of one's own otherwise.",
        ),
      ...paging(30, 20),
    })
    .strict(),
  available: () => true,
  run: async ({ user, facts }, { status, limit, offset }) => {
    const wanted = status ?? (facts.isAdmin ? "open" : "all");
    const [found, open] = await Promise.all([
      colleagueReports(
        { id: user.id, isAdmin: facts.isAdmin },
        wanted === "all" ? null : STATUS[wanted],
      ),
      prisma.colleagueReport.count({
        where: {
          status: "OPEN",
          ...(facts.isAdmin ? {} : { reporterId: user.id }),
        },
      }),
    ]);
    const { items, ...page } = pageOf(found, { limit, offset });
    return data(
      {
        reports: items.map((one) => ({
          id: one.id,
          status: WORD[one.status],
          reason: one.reason,
          filed_at: one.createdAt,
          filed_by: one.reporter
            ? { id: one.reporter.id, name: nameOf(one.reporter) }
            : { id: null, name: one.legacyReporter ?? "A former colleague" },
          about: [
            ...one.subjects.map(({ user }) => ({
              id: user.id,
              name: nameOf(user),
            })),
            // From before reports were kept: names with no account behind them.
            ...(one.legacySubjects ?? "")
              .split(",")
              .map((name) => name.trim())
              .filter(Boolean)
              .map((name) => ({ id: null, name })),
          ],
          closed_at: one.closedAt,
          closed_by: one.closedAt
            ? one.closedBy
              ? nameOf(one.closedBy)
              : "An admin"
            : null,
          closing_note: one.resolution,
        })),
        ...page,
        open,
      },
      found.length === REPORTS_SHOWN
        ? `Only the latest ${REPORTS_SHOWN} are reached, here and on the website.`
        : undefined,
    );
  },
});

const setStatus = defineTool({
  name: "set_colleague_report_status",
  title: "Close or reopen a report",
  description:
    "Admins only. Marks a colleague report actioned or dismissed, with an optional note on what was done or why not, or opens it again, which erases who closed it and the note. The person who filed it can see the outcome and the note; nobody is notified. Actioned records a decision: it fines nobody.",
  group: "reports",
  // Opening one again erases a note that is kept nowhere else.
  kind: "destructive",
  input: z
    .object({
      report_id: id("The report, from list_colleague_reports."),
      status: z
        .enum(["open", "actioned", "dismissed"])
        .describe("What it becomes."),
      note: z
        .string()
        .trim()
        .max(500)
        .nullable()
        .optional()
        .describe(
          "What was done, or why nothing was. Leave out to keep a note it already has; null removes it.",
        ),
    })
    .strict(),
  available: ({ facts }) => facts.isAdmin,
  run: async ({ facts }, { report_id, status, note }) => {
    if (!facts.isAdmin) return refused(NOT_FOUND, "report_id");
    const now = await prisma.colleagueReport.findUnique({
      where: { id: report_id },
      select: {
        status: true,
        resolution: true,
        closedBy: { select: { name: true, email: true } },
      },
    });
    if (!now) return refused(NOT_FOUND, "report_id");
    if (now.status === STATUS[status])
      return refused(
        `That report is already ${status}.${status === "open" ? "" : " To change its note, open it again first."}`,
        "status",
      );
    if (status === "open" && note)
      return refused("An open report has no note.", "note");
    const kept = (note === undefined ? now.resolution : note) || undefined;
    return fromThrowing(
      () => setReportStatus(report_id, STATUS[status], kept),
      {
        refusals: ["Not authorized"],
        worked: () =>
          done(
            status === "open"
              ? `The report is open again. It was ${WORD[now.status]}${now.closedBy ? `, closed by ${nameOf(now.closedBy)}` : ""}.${now.resolution ? ` Its note was erased: “${now.resolution}”.` : ""}`
              : `The report is marked ${status}${kept ? `, with the note “${kept}”` : ""}. Nobody was notified.`,
            { report_id, status },
          ),
      },
    );
  },
});

export const colleagueTools: AnyTool[] = [report, listReports, setStatus];
