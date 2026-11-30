/**
 * Head-count movements of a livestock batch and the batch's removal, shared
 * by the event route, the add-animal route and the delete routes so the
 * count, the movement row and its money entry always change together.
 */
import { prisma } from "@/lib/prisma";
import { canAccessRecord } from "@/lib/permissions";
import { archiveAttachmentsForOwner } from "@/lib/attachment-archive";
import {
  LivestockEventType,
  TransactionKind,
  TransactionType,
  type Prisma,
} from "@/generated/prisma/client";

type Tx = Prisma.TransactionClient;

export class LivestockError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/**
 * The account a purchase is paid from or a sale paid into — checked to be in
 * the workspace and visible to the user. A card pays through its account.
 */
export async function resolvePaySource(
  session: Parameters<typeof canAccessRecord>[0],
  workspaceId: string,
  accountId: string | null | undefined,
  cardId: string | null | undefined,
): Promise<{ accountId: string | null; cardId: string | null }> {
  let resolved = accountId ?? null;
  if (cardId) {
    const card = await prisma.card.findUnique({ where: { id: cardId } });
    if (!card || card.workspaceId !== workspaceId) throw new LivestockError("Card not found", 404);
    if (!canAccessRecord(session, card)) throw new LivestockError("Forbidden", 403);
    resolved = card.accountId ?? resolved;
  }
  if (resolved) {
    const acc = await prisma.account.findUnique({
      where: { id: resolved },
      select: { workspaceId: true, ownerUserId: true, sharedWithUserIds: true },
    });
    if (!acc || acc.workspaceId !== workspaceId) throw new LivestockError("Account not found", 404);
    if (!canAccessRecord(session, acc)) throw new LivestockError("Forbidden", 403);
  }
  return { accountId: resolved, cardId: cardId ?? null };
}

export type HeadEvent = {
  workspaceId: string;
  userId: string;
  batchId: string;
  eventType: "PURCHASE" | "BIRTH" | "DEATH" | "SALE";
  date: Date;
  count: number;
  unitValue: number | null;
  avgWeightKg?: number | null;
  totalWeightKg?: number | null;
  notes?: string | null;
  accountId: string | null;
  cardId: string | null;
  /** From resolveLivestockCategoryId — looked up before the transaction. */
  categoryId: string | null;
};

/**
 * Record a birth / purchase / death / sale: the movement row, its money entry
 * when a purchase or sale has a price, and the head count. Run it inside a
 * transaction.
 */
export async function recordHeadEvent(tx: Tx, e: HeadEvent) {
  const isFinancial = e.eventType === "PURCHASE" || e.eventType === "SALE";
  const total = e.unitValue != null ? Number((e.unitValue * e.count).toFixed(2)) : 0;
  let transactionId: string | null = null;
  if (isFinancial && total > 0) {
    const sale = e.eventType === "SALE";
    const txn = await tx.transaction.create({
      data: {
        workspaceId: e.workspaceId,
        type: sale ? TransactionType.INCOME : TransactionType.EXPENSE,
        kind: sale ? TransactionKind.AGRI_INCOME : TransactionKind.FARM_DEV,
        categoryId: e.categoryId,
        amount: total,
        description: `${sale ? "Sale" : "Purchase"} of ${e.count} (${e.notes ?? "livestock"})`,
        date: e.date,
        accountId: e.accountId,
        cardId: e.cardId,
        livestockBatchId: e.batchId,
        userId: e.userId,
        createdByUserId: e.userId,
      },
    });
    transactionId = txn.id;
  }
  const event = await tx.livestockEvent.create({
    data: {
      batchId: e.batchId,
      eventType: e.eventType as LivestockEventType,
      date: e.date,
      count: e.count,
      unitValue: e.unitValue,
      avgWeightKg: e.avgWeightKg ?? null,
      totalWeightKg: e.totalWeightKg ?? null,
      notes: e.notes ?? null,
      transactionId,
    },
  });
  const delta = e.eventType === "PURCHASE" || e.eventType === "BIRTH" ? e.count : -e.count;
  await tx.livestockBatch.update({
    where: { id: e.batchId },
    data: { currentCount: { increment: delta } },
  });
  return event;
}

/**
 * Why a batch can't be deleted, or null. A lease names the batch as its
 * asset, so it has to be changed first rather than left pointing at nothing.
 */
export async function batchDeleteBlocker(batchIds: string[]): Promise<string | null> {
  const leases = await prisma.lease.count({ where: { livestockBatchId: { in: batchIds } } });
  if (leases === 0) return null;
  return `${leases} lease${leases === 1 ? " is" : "s are"} against ${batchIds.length === 1 ? "this batch" : "these batches"} — change or delete ${leases === 1 ? "it" : "them"} on the Leases page first.`;
}

/**
 * Delete batches with everything recorded under them (movements, feed,
 * weighings, animals, milk, eggs, health, reminders); their documents are
 * archived. Money entries stay in Transactions, no longer tagged to a batch —
 * the money really moved, and removing it is a separate decision.
 */
export async function deleteBatches(
  tx: Tx,
  args: { workspaceId: string; userId: string; batchIds: string[] },
) {
  for (const id of args.batchIds) {
    await archiveAttachmentsForOwner({
      workspaceId: args.workspaceId,
      ownerKind: "LIVESTOCK_BATCH_DOCUMENT",
      ownerId: id,
      userId: args.userId,
      tx,
    });
  }
  await tx.livestockBatch.deleteMany({ where: { id: { in: args.batchIds } } });
}
