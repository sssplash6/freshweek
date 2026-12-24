import * as z from "zod";

import { markAllNotificationsRead } from "@/app/notifications/actions";
import {
  data,
  defineTool,
  done,
  fromThrowing,
  id,
  pageOf,
  paging,
  refused,
  siteUrl,
  type AnyTool,
} from "@/lib/mcp/define";
import { dashboard } from "@/lib/mcp/tools/account/dashboard";
import { guides } from "@/lib/mcp/tools/account/guides";
import { UPLOAD_PURPOSE_NAMES } from "@/lib/mcp/upload-purposes";
import {
  createUpload,
  uploadFor,
  uploadPath,
  UPLOAD_TTL_MINUTES,
} from "@/lib/mcp/uploads";
import {
  NOTIFICATION_LIMIT,
  notificationsOf,
  unreadCountOf,
} from "@/lib/notificationList";
import { prisma } from "@/lib/prisma";

/** The signed-in person themself: who they are, their notifications, and files on their way to a tool. */

const everyone = () => true;

const getMe = defineTool({
  name: "get_me",
  title: "Who am I",
  description:
    "The signed-in person's own account: name, email, whether they are approved and have finished setting up, the departments they sit in and which they lead, what else the site lets them do (admin, finance, daily reports, content plan, notepad), and how many notifications are unread. While somebody waits for approval, requested_department is the one they said they are joining; before setup is finished, complete_onboarding finishes it. id is the one other tools take for a person. It says nothing about how they are paid: payment details are only on the website.",
  group: "account",
  kind: "read",
  input: z.object({}).strict(),
  available: everyone,
  run: async ({ user, facts }) => {
    const [
      approved,
      onboarded,
      memberships,
      isMarketing,
      seesContentPlan,
      unread,
      account,
    ] = await Promise.all([
      facts.approved(),
      facts.onboarded(),
      facts.memberships(),
      facts.isMarketing(),
      facts.seesContentPlan(),
      unreadCountOf(user.id),
      prisma.user.findUniqueOrThrow({
        where: { id: user.id },
        select: {
          birthday: true,
          requestedDepartment: { select: { id: true, name: true } },
        },
      }),
    ]);
    return data({
      id: user.id,
      name: user.name,
      email: user.email,
      approved,
      finished_setting_up: onboarded,
      // Once they are in, what they asked for says nothing any more.
      ...(approved
        ? {}
        : { requested_department: account.requestedDepartment }),
      departments: memberships.map((seat) => ({
        id: seat.departmentId,
        name: seat.name,
        role: seat.role === "LEAD" ? "lead" : "member",
        mini_department: seat.mini,
      })),
      admin: facts.isAdmin,
      finance: facts.isFinance,
      sees_all_payroll: facts.seesAllPayroll,
      files_daily_reports: facts.isDailyReporter,
      reads_daily_reports: facts.isReportRecipient,
      works_in_content_plan: isMarketing,
      sees_content_plan: seesContentPlan,
      has_notepad: facts.hasNotepad,
      birthday_on_file: account.birthday !== null,
      unread_notifications: unread,
    });
  },
});

const listNotifications = defineTool({
  name: "list_notifications",
  title: "List notifications",
  description: `The signed-in person's own notifications, newest first, with how many are unread in all: fines, rewards, assigned tasks, reports, payroll, meetings and the content plan. It reaches back over the latest ${NOTIFICATION_LIMIT}, as the website does. Reading them here does not mark them read. For more, ask again with offset set to next_offset.`,
  group: "account",
  kind: "read",
  input: z
    .object({
      unread_only: z
        .boolean()
        .default(false)
        .describe("True for only the ones not read yet."),
      ...paging(100, 25),
    })
    .strict(),
  available: everyone,
  run: async ({ user }, { unread_only, limit, offset }) => {
    const [{ notifications, truncated }, unread] = await Promise.all([
      notificationsOf(user.id),
      unreadCountOf(user.id),
    ]);
    const { items, ...page } = pageOf(
      unread_only
        ? notifications.filter((one) => one.readAt === null)
        : notifications,
      { limit, offset },
    );
    return data(
      {
        notifications: items.map((one) => ({
          id: one.id,
          type: one.type.toLowerCase(),
          message: one.message,
          at: one.createdAt,
          read: one.readAt !== null,
        })),
        ...page,
        unread,
      },
      truncated
        ? `There are older ones than the latest ${NOTIFICATION_LIMIT}, which neither this nor the website shows.`
        : undefined,
    );
  },
});

const markAllRead = defineTool({
  name: "mark_all_notifications_read",
  title: "Mark all notifications read",
  description:
    "Marks every notification of the signed-in person read, as the button on the website does. It can't be undone: afterwards nothing says which ones were new. Nobody else is told.",
  group: "account",
  kind: "write",
  idempotent: true,
  input: z.object({}).strict(),
  available: everyone,
  run: async ({ user }) => {
    const unread = await unreadCountOf(user.id);
    return fromThrowing(markAllNotificationsRead, {
      refusals: ["Not authenticated"],
      worked:
        unread === 0
          ? "There was nothing unread."
          : `Marked ${unread} ${unread === 1 ? "notification" : "notifications"} read.`,
    });
  },
});

const createUploadLink = defineTool({
  name: "create_upload_link",
  title: "Make an upload link",
  description: `Makes a page on FreshWeek where the signed-in person can drop one file, for a tool that needs one: this connector can't be sent files directly. Give the person the url and ask them to open it, signed in to FreshWeek, and drop the file. Then pass upload_id to the tool that uses it; get_upload_status says whether the file is there yet. The link is theirs alone, works for ${UPLOAD_TTL_MINUTES} minutes and holds one file for one use. Never ask for anything that shows bank or card details. Asking again with the same purpose and label before anything is dropped gives the same link. By itself it changes nothing on any record.`,
  group: "account",
  kind: "write",
  idempotent: true,
  input: z
    .object({
      purpose: z
        .enum(UPLOAD_PURPOSE_NAMES)
        .describe(
          "What the file is for: meeting_pdf is a PDF up to 8 MB, expense_receipt a photo or PDF up to 4 MB. The tool that uses it takes only its own purpose.",
        ),
      label: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .describe(
          'What to drop, as the person will read it on the page: "The taxi receipt". It becomes the name of the file too. Use a different label for each file.',
        ),
    })
    .strict(),
  available: everyone,
  run: async ({ user }, { purpose, label }) => {
    const { upload, isNew } = await createUpload(user.id, { purpose, label });
    const same = isNew
      ? ""
      : " It is the link from before, where nothing has been dropped yet: for another file, ask with a different label.";
    return done(
      `Open this link and drop the file. It works for ${UPLOAD_TTL_MINUTES} minutes.${same}`,
      {
        upload_id: upload.id,
        url: siteUrl(uploadPath(upload.id)),
        purpose,
        label,
        expires_at: upload.expiresAt,
      },
    );
  },
});

const getUploadStatus = defineTool({
  name: "get_upload_status",
  title: "Check an upload",
  description:
    "Whether the file has been dropped at a link from create_upload_link. status is waiting (nothing dropped yet), ready (pass upload_id to the tool that uses it) or used (a tool has taken it; make a new link for another).",
  group: "account",
  kind: "read",
  input: z
    .object({ upload_id: id("The upload_id create_upload_link returned.") })
    .strict(),
  available: everyone,
  run: async ({ user }, { upload_id }) => {
    const upload = await uploadFor(user.id, upload_id);
    if (!upload)
      return refused(
        "There's no such upload, or its link has expired. Make a new one with create_upload_link.",
        "upload_id",
      );
    return data({
      upload_id: upload.id,
      status: upload.state,
      purpose: upload.purpose,
      label: upload.label,
      type: upload.mimeType,
      size_bytes: upload.size,
      expires_at: upload.expiresAt,
      url: siteUrl(uploadPath(upload.id)),
    });
  },
});

export const account: AnyTool[] = [
  getMe,
  listNotifications,
  markAllRead,
  createUploadLink,
  getUploadStatus,
  ...dashboard,
  ...guides,
];
