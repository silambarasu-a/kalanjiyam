import { prisma } from "@/lib/prisma";
import type { AttachmentOwnerKind } from "@/lib/attachments";

/** A row that exists but isn't the kind of owner asked for. */
const NOT_THIS_KIND = "\u0000not-this-kind";

/**
 * Polymorphic owner resolver: looks up the parent row for an
 * `(ownerKind, ownerId)` pair, then enforces workspace isolation.
 *
 * Returns true only when the parent row exists AND belongs to the
 * caller's workspace. Returns false on any other case so the route can
 * 404 the caller — never leak existence of cross-workspace rows.
 *
 * Add a new owner kind by extending `ownerWorkspace` + ATTACHMENT_POLICY
 * in src/lib/attachments.ts.
 */
export async function assertOwnerInWorkspace(
  ownerKind: AttachmentOwnerKind,
  ownerId: string,
  workspaceId: string,
): Promise<boolean> {
  return (await ownerWorkspace(ownerKind, ownerId)) === workspaceId;
}

/**
 * A draft upload (instant-upload before the parent row is saved): the
 * owner may not exist yet — but an id that is already another
 * workspace's row is refused, so a draft can't hang a file on it.
 */
export async function draftOwnerAllowed(
  ownerKind: AttachmentOwnerKind,
  ownerId: string,
  workspaceId: string,
): Promise<boolean> {
  const owner = await ownerWorkspace(ownerKind, ownerId);
  return owner === undefined || owner === workspaceId;
}

/** The workspace an owner row belongs to; undefined when there's no such row. */
async function ownerWorkspace(
  ownerKind: AttachmentOwnerKind,
  ownerId: string,
): Promise<string | undefined> {
  switch (ownerKind) {
    case "VEHICLE_DOCUMENT": {
      const row = await prisma.vehicleDocument.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "INSURANCE_POLICY": {
      const row = await prisma.investment.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true, kind: true },
      });
      return row ? (row.kind === "INSURANCE" ? row.workspaceId : NOT_THIS_KIND) : undefined;
    }
    case "CARD_STATEMENT": {
      const row = await prisma.cardStatement.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "TRANSACTION_RECEIPT": {
      const row = await prisma.transaction.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "CROP_BATCH_BILL": {
      const row = await prisma.crop.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "LOAN_DOCUMENT": {
      const row = await prisma.loan.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "INCOME_PROOF": {
      // Income proofs attach to a Contact (the earner). Re-purpose if a
      // dedicated IncomeProof model arrives.
      const row = await prisma.contact.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "CONTACT_DOCUMENT": {
      // General documents (ID proofs, agreements, photos) attached
      // directly to a Contact.
      const row = await prisma.contact.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "EVENT_DOCUMENT": {
      const row = await prisma.event.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "UTILITY_BILL": {
      const row = await prisma.utilityBill.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "SUBSCRIPTION_DOCUMENT": {
      const row = await prisma.subscription.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "LIVESTOCK_BATCH_DOCUMENT": {
      // Batches don't store workspaceId directly — hop through the
      // parent Livestock row.
      const row = await prisma.livestockBatch.findUnique({
        where: { id: ownerId },
        select: { livestock: { select: { workspaceId: true } } },
      });
      return row ? row.livestock.workspaceId : undefined;
    }
    case "LIVESTOCK_CONTRACT_DOCUMENT": {
      const row = await prisma.livestockContract.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "MEDICAL_RECORD_DOCUMENT": {
      const row = await prisma.medicalRecord.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "GOLD_BILL": {
      const row = await prisma.goldAcquisition.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "GOLD_ORNAMENT": {
      const row = await prisma.goldOrnament.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    case "INVESTMENT_DOCUMENT": {
      const row = await prisma.investment.findUnique({
        where: { id: ownerId },
        select: { workspaceId: true },
      });
      return row ? row.workspaceId : undefined;
    }
    default: {
      const exhaustive: never = ownerKind;
      void exhaustive;
      return NOT_THIS_KIND;
    }
  }
}
