import {
  InvestmentAction,
  ReminderStatus,
  TransactionType,
  type Prisma,
} from "@/generated/prisma/client";
import { advanceDate } from "@/lib/reminder-schedule";

export type InvestmentBuyInput = {
  workspaceId: string;
  userId: string;
  investmentId: string;
  /** Rupees that left the account, charges (stamp duty) included. */
  amount: number;
  /** Units bought; null when unknown. */
  units: number | null;
  /** Price per unit (a fund's NAV); null when unknown. */
  price: number | null;
  date: Date;
  accountId: string;
  cardId?: string | null;
  description: string;
  categoryId?: string | null;
  /**
   * The SIP_BUY reminder this instalment clears: it's confirmed against the
   * new transaction and the holding's next due date moves one cycle on, as
   * confirming it from the Reminders page does.
   */
  reminderId?: string | null;
};

/**
 * Record a purchase into an existing holding: the INVESTMENT/BUY
 * transaction, and the holding's invested amount, units and
 * weighted-average price — the rows POST /api/reminders/:id/confirm writes
 * for a SIP instalment, with the NAV taken as given instead of derived from
 * amount ÷ units (which would fold the stamp duty into the price).
 *
 * Must run inside a `$transaction`. The caller has already checked the
 * account, the holding and that the account can pay.
 */
export async function recordInvestmentBuy(
  tx: Prisma.TransactionClient,
  input: InvestmentBuyInput,
): Promise<{ transactionId: string }> {
  const inv = await tx.investment.findUniqueOrThrow({ where: { id: input.investmentId } });
  const txn = await tx.transaction.create({
    data: {
      workspaceId: input.workspaceId,
      type: TransactionType.INVESTMENT,
      amount: input.amount,
      description: input.description,
      date: input.date,
      accountId: input.accountId,
      cardId: input.cardId ?? null,
      categoryId: input.categoryId ?? null,
      investmentId: inv.id,
      investmentAction: InvestmentAction.BUY,
      investmentQty: input.units,
      investmentPrice: input.price,
      userId: input.userId,
      createdByUserId: input.userId,
    },
    select: { id: true },
  });

  const oldQty = Number(inv.quantity ?? 0);
  const oldPrice = Number(inv.purchasePrice ?? 0);
  const units = input.units;
  const price = input.price;
  await tx.investment.update({
    where: { id: inv.id },
    data: {
      amount: Number(inv.amount) + input.amount,
      ...(input.reminderId && inv.premiumFrequency && inv.nextDueDate
        ? { nextDueDate: advanceDate(inv.nextDueDate, inv.premiumFrequency) }
        : {}),
      ...(units != null && units > 0
        ? {
            quantity: oldQty + units,
            ...(price != null && price > 0
              ? {
                  purchasePrice:
                    oldQty > 0 && oldPrice > 0 ? (oldQty * oldPrice + units * price) / (oldQty + units) : price,
                }
              : {}),
          }
        : {}),
    },
  });

  if (input.reminderId) {
    await tx.investmentReminder.update({
      where: { id: input.reminderId },
      data: { status: ReminderStatus.CONFIRMED, confirmedTransactionId: txn.id },
    });
  }
  return { transactionId: txn.id };
}
