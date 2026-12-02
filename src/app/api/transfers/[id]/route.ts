import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { canModifyRecord } from "@/lib/permissions";
import { recomputeStatementPaidAt } from "@/lib/card-statement-service";
import { reconcileChargesForDeletedTransfer } from "@/lib/cascades";
import { archiveAttachmentsForOwner } from "@/lib/attachment-archive";

function err(e: unknown) {
  if (e instanceof WorkspaceAccessError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireWorkspace("transfers", "write");
    const session = await auth();
    const { id } = await context.params;
    const transfer = await prisma.transfer.findUnique({
      where: { id },
      include: {
        fromAccount: { select: { sharedWithUserIds: true } },
        toAccount: { select: { sharedWithUserIds: true } },
      },
    });
    if (!transfer || transfer.workspaceId !== ctx.workspaceId) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    // Either side's account-shared users can modify; one side may be a
    // member (no account row), so merge both lists and tolerate null.
    const sharedWithUserIds = [
      ...(transfer.fromAccount?.sharedWithUserIds ?? []),
      ...(transfer.toAccount?.sharedWithUserIds ?? []),
    ];
    if (
      !canModifyRecord(session, {
        ownerUserId: transfer.userId,
        sharedWithUserIds,
      })
    ) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    // Capture the statementId before deletion so we can recompute its
    // paidAt afterwards (this transfer might have been the one closing
    // the bill).
    const tagged = transfer.statementId;
    await prisma.$transaction(async (tx) => {
      // Reconcile the obligation this transfer created BEFORE the row goes.
      // An `oweBack` charge points back via sourceTransferId (SetNull → it
      // would survive sourceless) and an `expectBack` charge hangs off the
      // leg's TransactionSplit (Cascade → it would survive with no
      // back-reference at all). Either way it outlives the money that
      // created it unless we deal with it here.
      await reconcileChargesForDeletedTransfer(tx, id);
      // Cascade: legs reference transferId with onDelete: Cascade.
      await tx.transfer.delete({ where: { id } });
      // The GST expense of a currency conversion is NOT a leg (it has no
      // transferId, so it counts as a real expense) and so isn't covered
      // by that cascade. It belongs to this transfer and has no meaning
      // without it — remove it here, receipts first, same as any other
      // transaction delete.
      if (transfer.feeTransactionId) {
        await archiveAttachmentsForOwner({
          workspaceId: ctx.workspaceId,
          ownerKind: "TRANSACTION_RECEIPT",
          ownerId: transfer.feeTransactionId,
          userId: ctx.userId,
          tx,
        });
        await tx.transaction.delete({ where: { id: transfer.feeTransactionId } });
      }
      // Points / cashback used on a card bill: credited to the card along
      // with this payment, so it goes with it (same reasoning as the GST).
      if (transfer.rewardTransactionId) {
        await archiveAttachmentsForOwner({
          workspaceId: ctx.workspaceId,
          ownerKind: "TRANSACTION_RECEIPT",
          ownerId: transfer.rewardTransactionId,
          userId: ctx.userId,
          tx,
        });
        await tx.transaction.delete({ where: { id: transfer.rewardTransactionId } });
      }
    });
    if (tagged) {
      await recomputeStatementPaidAt(tagged);
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    return err(e);
  }
}
