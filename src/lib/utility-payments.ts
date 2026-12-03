import {
  ReminderStatus,
  TransactionKind,
  TransactionType,
  type Prisma,
  type UtilityBillCycle,
  type UtilityKind,
} from "@/generated/prisma/client";
import { billDescription, formatBillDate, utilityKindLabel } from "@/lib/bill-schedule";
import { resyncPrepaidReminder } from "@/lib/prepaid-reminder";

/**
 * The writes behind paying a utility bill and recharging a prepaid
 * connection, shared by the Bills page's routes and the bank-alert form so
 * both leave the same rows behind. Each runs inside the caller's database
 * transaction; the caller has already checked access and the source.
 */

export class UtilityPayError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

type PayProvider = {
  id: string;
  kind: UtilityKind;
  providerName: string;
  billingCycle: UtilityBillCycle;
};

type PayBill = {
  id: string;
  billDate: Date;
  periodFrom: Date | null;
  periodTo: Date | null;
};

/**
 * Mark a bill paid: the EXPENSE (kind UTILITY_BILL) for what the source
 * paid, the bill stamped paid with what came from the advance, the advance
 * drawn down and the bill's reminders confirmed. Throws 409 when the bill
 * was paid meanwhile. Returns the advance left after this payment, or null
 * when none was used.
 */
export async function writeBillPayment(
  tx: Prisma.TransactionClient,
  a: {
    workspaceId: string;
    userId: string;
    provider: PayProvider;
    bill: PayBill;
    cashAmount: number;
    advanceApplied: number;
    paidOn: Date;
    accountId: string | null;
    cardId: string | null;
    categoryId: string | null;
    description?: string | null;
  },
): Promise<{ transactionId: string; remainingAdvance: number | null }> {
  const txn = await tx.transaction.create({
    data: {
      workspaceId: a.workspaceId,
      type: TransactionType.EXPENSE,
      kind: TransactionKind.UTILITY_BILL,
      amount: a.cashAmount,
      description: (
        a.description?.trim() ||
        billDescription({
          kind: a.provider.kind,
          providerName: a.provider.providerName,
          billDate: a.bill.billDate,
          cycle: a.provider.billingCycle,
          // The window the bill itself states, when recorded — the
          // cycle-derived guess would misdescribe an off-cycle bill, and
          // this string is permanent in the ledger.
          period: a.bill,
        })
      ).slice(0, 200),
      date: a.paidOn,
      categoryId: a.categoryId,
      accountId: a.cashAmount > 0 ? a.accountId : null,
      cardId: a.cashAmount > 0 ? a.cardId : null,
      utilityProviderId: a.provider.id,
      utilityBillId: a.bill.id,
      userId: a.userId,
      createdByUserId: a.userId,
    },
  });
  const paid = await tx.utilityBill.updateMany({
    where: { id: a.bill.id, paidAt: null },
    data: { paidAt: a.paidOn, paidTransactionId: txn.id, advanceApplied: a.advanceApplied },
  });
  if (paid.count !== 1) throw new UtilityPayError(409, "Bill is already paid");
  // Read the advance back inside the transaction so what's reported is the
  // true balance even under concurrent pays.
  let remainingAdvance: number | null = null;
  if (a.advanceApplied > 0) {
    const updated = await tx.utilityProvider.update({
      where: { id: a.provider.id },
      data: { advanceBalance: { decrement: a.advanceApplied } },
      select: { advanceBalance: true },
    });
    remainingAdvance = Number(updated.advanceBalance);
  }
  await tx.investmentReminder.updateMany({
    where: { utilityBillId: a.bill.id },
    data: { status: ReminderStatus.CONFIRMED, confirmedTransactionId: txn.id },
  });
  return { transactionId: txn.id, remainingAdvance };
}

/**
 * Record a prepaid recharge: the EXPENSE for it, the connection's new
 * validity (and plan length, to prefill the next one) and its single
 * expiry reminder re-pointed onto the new date.
 */
export async function writeRecharge(
  tx: Prisma.TransactionClient,
  a: {
    workspaceId: string;
    userId: string;
    provider: { id: string; kind: UtilityKind; providerName: string };
    amount: number;
    validUntil: Date;
    validityDays: number | null;
    paidOn: Date;
    accountId: string | null;
    cardId: string | null;
    categoryId: string | null;
    description?: string | null;
  },
): Promise<{ transactionId: string }> {
  const txn = await tx.transaction.create({
    data: {
      workspaceId: a.workspaceId,
      type: TransactionType.EXPENSE,
      kind: TransactionKind.UTILITY_BILL,
      amount: a.amount,
      description: (
        a.description?.trim() ||
        `${utilityKindLabel(a.provider.kind)}: ${a.provider.providerName} recharge — valid till ${formatBillDate(a.validUntil)}`
      ).slice(0, 200),
      date: a.paidOn,
      categoryId: a.categoryId,
      accountId: a.accountId,
      cardId: a.cardId,
      utilityProviderId: a.provider.id,
      userId: a.userId,
      createdByUserId: a.userId,
    },
  });
  await tx.utilityProvider.update({
    where: { id: a.provider.id },
    data: {
      validUntil: a.validUntil,
      rechargeValidityDays: a.validityDays != null ? a.validityDays : undefined,
    },
  });
  await resyncPrepaidReminder(tx, {
    workspaceId: a.workspaceId,
    providerId: a.provider.id,
    validUntil: a.validUntil,
  });
  return { transactionId: txn.id };
}
