// Server-only: who owes what in fines, and what has been settled. For admins
// alone, and this asks nobody's permission: /penalties does before it calls.

import { prisma } from "@/lib/prisma";
import { resolveAvatar } from "@/lib/avatar";
import { departmentLine } from "@/lib/team";
import { formatDateTimeTz } from "@/lib/dates";
import type { Prisma } from "@/generated/prisma/client";
import type { PenaltyType } from "@/lib/penalties";
import type { ReceiptLine } from "./_components/FineArchive";
import { REASONS } from "./reasons";

/** A line that also says what the fine was for: the matrix's columns fold some kinds into "Other". */
type LedgerLine = ReceiptLine & { type: PenaltyType };

/** Everybody with every fine they were given, or only the people `where` names. */
export function finedPeople(where: Prisma.UserWhereInput = {}) {
  return prisma.user.findMany({
    where,
    orderBy: [{ name: "asc" }, { email: "asc" }],
    select: {
      id: true,
      name: true,
      email: true,
      memberships: {
        select: { role: true, department: { select: { name: true } } },
      },
      avatar: true,
      penalties: {
        // Oldest first — the order a settlement is applied in, so every
        // list built from this reads in the same order money moves.
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          type: true,
          amount: true,
          paidAmount: true,
          note: true,
          createdAt: true,
          paidAt: true,
          payments: {
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            select: {
              id: true,
              amount: true,
              batchId: true,
              source: true,
              createdAt: true,
            },
          },
        },
      },
    },
  });
}

export function fineLedger(users: Awaited<ReturnType<typeof finedPeople>>) {
  const reasonIndexOf = (type: string) => {
    const idx = REASONS.findIndex((r) => r.type === type);
    // Unknown types land in the "Other" column rather than crashing.
    return idx === -1 ? REASONS.length - 1 : idx;
  };

  // Build both sides of each person's ledger. Settling isn't all-or-nothing per
  // fine any more, so "active" and "settled" aren't two piles of fines: a fine
  // is open until its last dollar is paid, and the settled side is the payment
  // history — receipts, each spread over the fines it went to. Both are empty
  // for non-admins, who see their own fines on their dashboard instead.
  const built = users.map((u) => {
    const av = resolveAvatar(u.avatar, u.email ?? u.id);
    const open = u.penalties.filter((p) => p.paidAt == null);
    const owedOn = (p: { amount: number; paidAmount: number }) =>
      p.amount - p.paidAmount;

    const byType: Record<string, number> = {};
    for (const p of open) byType[p.type] = (byType[p.type] ?? 0) + owedOn(p);
    const outstanding = open.reduce((s, p) => s + owedOn(p), 0);
    // Money already sitting against fines that are still open — the part
    // payments. Distinct from `paid`, which counts everything ever settled.
    const partPaid = open.reduce((s, p) => s + p.paidAmount, 0);
    const paid = u.penalties.reduce((s, p) => s + p.paidAmount, 0);

    // Group every payment into the settlement it was part of. One settle action
    // writes one batch, however many fines it touched, so a batch is a receipt.
    const byBatch = new Map<
      string,
      {
        batchId: string;
        at: number;
        dateLabel: string;
        amount: number;
        viaPayroll: boolean;
        lines: LedgerLine[];
      }
    >();
    for (const p of u.penalties) {
      // A fine is closed by its final payment — that's the one that reads
      // "cleared" rather than "$20 of $60".
      const closing = p.paidAt != null ? p.payments.at(-1)?.id : undefined;
      for (const pay of p.payments) {
        const receipt = byBatch.get(pay.batchId) ?? {
          batchId: pay.batchId,
          at: pay.createdAt.getTime(),
          dateLabel: formatDateTimeTz(pay.createdAt),
          amount: 0,
          viaPayroll: false,
          lines: [] as LedgerLine[],
        };
        receipt.amount += pay.amount;
        // One settle action = one batch = one source; any PAYROLL row marks
        // the whole receipt as the automatic payroll deduction.
        receipt.viaPayroll ||= pay.source === "PAYROLL";
        receipt.lines.push({
          id: pay.id,
          type: p.type,
          reasonIndex: reasonIndexOf(p.type),
          note: p.note,
          amount: pay.amount,
          fineAmount: p.amount,
          cleared: pay.id === closing,
        });
        byBatch.set(pay.batchId, receipt);
      }
    }
    // Newest settlement first.
    const receipts = [...byBatch.values()]
      .sort((a, b) => b.at - a.at)
      .map((r) => ({
        batchId: r.batchId,
        at: new Date(r.at),
        dateLabel: r.dateLabel,
        amount: r.amount,
        viaPayroll: r.viaPayroll,
        lines: r.lines,
      }));

    return {
      id: u.id,
      name: u.name ?? u.email ?? "—",
      department: departmentLine(u.memberships),
      emoji: av.emoji,
      bg: av.bg,
      outstanding,
      partPaid,
      paid,
      clearedCount: u.penalties.filter((p) => p.paidAt != null).length,
      cells: REASONS.map((r) => byType[r.type] ?? 0),
      fines: open.map((p) => ({
        id: p.id,
        type: p.type,
        at: p.createdAt,
        reasonIndex: reasonIndexOf(p.type),
        note: p.note,
        dateLabel: formatDateTimeTz(p.createdAt),
        amount: p.amount,
        paidAmount: p.paidAmount,
      })),
      receipts,
    };
  });

  // Active matrix: only people who still owe, heaviest first.
  const rows = built
    .filter((r) => r.outstanding > 0)
    .sort(
      (a, b) => b.outstanding - a.outstanding || a.name.localeCompare(b.name),
    );

  // Settled: everyone who has paid something, most paid first.
  const archiveRows = built
    .filter((r) => r.receipts.length > 0)
    .map((r) => ({
      id: r.id,
      name: r.name,
      department: r.department,
      emoji: r.emoji,
      bg: r.bg,
      paid: r.paid,
      clearedCount: r.clearedCount,
      stillOwed: r.outstanding,
      receipts: r.receipts,
    }))
    .sort((a, b) => b.paid - a.paid || a.name.localeCompare(b.name));

  const grandOutstanding = rows.reduce((s, r) => s + r.outstanding, 0);
  const grandPaid = built.reduce((s, r) => s + r.paid, 0);

  return { rows, archiveRows, grandOutstanding, grandPaid };
}
