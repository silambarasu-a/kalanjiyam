import type { z } from "zod";
import { prisma } from "@/lib/prisma";
import { canAccessRecord } from "@/lib/permissions";
import { transferCreateSchema } from "@/lib/validators-domain";
import { TransactionKind, TransactionType, type Prisma } from "@/generated/prisma/client";
import { createContactTransfer } from "@/lib/contact-transfer";
import {
  findStatementForPayment,
  materializeStatementsFor,
  recomputeStatementPaidAt,
} from "@/lib/card-statement-service";
import { formatMoney, isForeignWallet, round2 } from "@/lib/brokerage";
import { assertWalletCanPay, resolveBankChargesCategoryId } from "@/lib/brokerage-wallet";

export type TransferInput = z.infer<typeof transferCreateSchema>;

/** A refusal with the HTTP status the route answers with. */
export class TransferError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export type TransferResult = {
  id: string;
  /** The leg on the paying account, when that side is an account. */
  fromLegId: string | null;
  /** The leg on the receiving account, when that side is an account. */
  toLegId: string | null;
};

type Session = Parameters<typeof canAccessRecord>[0];

/**
 * Record a transfer — between two of the user's accounts (a card bill
 * payment when the destination is a credit card's account, a conversion
 * when one side is a foreign-currency brokerage wallet) or between an
 * account and a contact. Shared by POST /api/transfers and the bank-alert
 * flow so both write the identical set of rows.
 *
 * `inTx` runs inside the same database transaction once the rows exist,
 * so a caller can tie its own writes to the transfer all-or-nothing.
 */
export async function createTransfer(
  ctx: { workspaceId: string; userId: string },
  session: Session,
  input: TransferInput,
  inTx?: (tx: Prisma.TransactionClient, result: TransferResult) => Promise<void>,
): Promise<TransferResult> {
  const {
    fromAccountId,
    fromContactId,
    toAccountId,
    toContactId,
    amount,
    date: dateStr,
    notes,
    expectBack,
    oweBack,
    fx,
  } = input;
  const reward = round2(input.rewardAmount ?? 0);

  // Resolve each side. The validator guarantees exactly one of (account,
  // member) is set on each side, and that at least one side is an account.
  let fromAccount: Awaited<ReturnType<typeof prisma.account.findUnique>> = null;
  let fromContact: Awaited<ReturnType<typeof prisma.contact.findUnique>> = null;
  let toAccount: Awaited<ReturnType<typeof prisma.account.findUnique>> = null;
  let toContact: Awaited<ReturnType<typeof prisma.contact.findUnique>> = null;

  if (fromAccountId) {
    fromAccount = await prisma.account.findUnique({ where: { id: fromAccountId } });
    if (!fromAccount || fromAccount.workspaceId !== ctx.workspaceId) {
      throw new TransferError(404, "Account not found");
    }
    if (!canAccessRecord(session, fromAccount)) throw new TransferError(403, "Forbidden");
  } else if (fromContactId) {
    fromContact = await prisma.contact.findUnique({ where: { id: fromContactId } });
    if (!fromContact || fromContact.workspaceId !== ctx.workspaceId) {
      throw new TransferError(404, "Member not found");
    }
  }

  if (toAccountId) {
    toAccount = await prisma.account.findUnique({ where: { id: toAccountId } });
    if (!toAccount || toAccount.workspaceId !== ctx.workspaceId) {
      throw new TransferError(404, "Account not found");
    }
    if (!canAccessRecord(session, toAccount)) throw new TransferError(403, "Forbidden");
  } else if (toContactId) {
    toContact = await prisma.contact.findUnique({ where: { id: toContactId } });
    if (!toContact || toContact.workspaceId !== ctx.workspaceId) {
      throw new TransferError(404, "Member not found");
    }
  }

  // ── Currency conversion ─────────────────────────────────────────────
  // A foreign-currency brokerage wallet on one side turns this into a
  // conversion: `amount` is the INR that moved on the rupee side and
  // `fx.amount` what the wallet gained (deposit) or gave up (withdrawal).
  // The rate is derived, never taken from the client, so the three
  // figures on the row always agree.
  const fromForeign = isForeignWallet(fromAccount);
  const toForeign = isForeignWallet(toAccount);
  let conversion: {
    wallet: NonNullable<typeof fromAccount>;
    rupeeAccount: NonNullable<typeof fromAccount>;
    fxAmount: number;
    fxRate: number;
    cgst: number;
    sgst: number;
  } | null = null;
  if (fromForeign || toForeign) {
    if (!fromAccount || !toAccount) {
      throw new TransferError(
        400,
        "A foreign-currency wallet can only be funded from, or withdrawn to, one of your own accounts",
      );
    }
    if (fromForeign && toForeign) {
      throw new TransferError(
        400,
        "Moving money directly between two foreign-currency wallets isn't supported — withdraw to a rupee account first",
      );
    }
    const wallet = fromForeign ? fromAccount : toAccount;
    const rupeeAccount = fromForeign ? toAccount : fromAccount;
    if (rupeeAccount.kind === "CARD") {
      throw new TransferError(400, "Pick a bank, cash or wallet account for the rupee side of a conversion");
    }
    if (!fx) {
      throw new TransferError(
        400,
        `Enter the ${wallet.currency} amount — ${wallet.name}'s wallet is in ${wallet.currency}`,
      );
    }
    conversion = {
      wallet,
      rupeeAccount,
      fxAmount: round2(fx.amount),
      fxRate: amount / fx.amount,
      cgst: round2(fx.cgst ?? 0),
      sgst: round2(fx.sgst ?? 0),
    };
  } else if (fx) {
    throw new TransferError(400, "A currency conversion needs a foreign-currency brokerage wallet on one side");
  }

  // A brokerage wallet can't pay out more than it holds — in its own
  // currency, which for a foreign wallet is `fx.amount`, not `amount`.
  if (fromAccount?.kind === "BROKERAGE") {
    await assertWalletCanPay(fromAccount, {
      amountInr: amount,
      fxAmount: conversion?.fxAmount ?? null,
    });
  }

  // Points / cashback ride only on a card bill paid from an account: the
  // card is credited for them, the paying account isn't charged.
  if (reward > 0) {
    if (!fromAccount || toAccount?.kind !== "CARD" || conversion) {
      throw new TransferError(400, "Points or cashback only go with a credit card bill paid from one of your accounts");
    }
    if (fromAccount.kind === "CARD") {
      throw new TransferError(400, "Pay a card bill from a bank account, wallet or cash");
    }
  }
  const rewardCategoryId = reward > 0 ? await resolveRewardsCategoryId(ctx.workspaceId) : null;

  const conversionGst = conversion ? round2(conversion.cgst + conversion.sgst) : 0;
  const feeCategoryId = conversionGst > 0 ? await resolveBankChargesCategoryId(ctx.workspaceId) : null;
  // "₹88,500.00 → $1,000.00" for a deposit, the reverse for a withdrawal.
  const conversionLabel = conversion
    ? fromForeign
      ? `${formatMoney(conversion.fxAmount, conversion.wallet.currency)} → ${formatMoney(amount, "INR")}`
      : `${formatMoney(amount, "INR")} → ${formatMoney(conversion.fxAmount, conversion.wallet.currency)}`
    : null;

  const date = new Date(dateStr);
  // When the destination is a credit-card companion account, this
  // transfer is a bill payment. Make sure all closed statements exist
  // before we look for one to tag, then pick the best match. Tagging
  // ahead of `tx.transfer.create` keeps the row's statementId consistent
  // from the start.
  let statementIdToTag: string | null = null;
  if (toAccount && toAccount.kind === "CARD") {
    await materializeStatementsFor(toAccount.id, date);
    statementIdToTag = await findStatementForPayment(toAccount.id);
  }

  const result = await prisma.$transaction(async (tx) => {
    let out: TransferResult;
    // One side is a contact → both of those shapes live in
    // createContactTransfer, shared with the bulk-settle leftover so the
    // two record an identical set of rows. The validator guarantees the
    // other side is an account.
    if (!fromAccount || !toAccount) {
      const contact = (fromContact ?? toContact)!;
      const account = (fromAccount ?? toAccount)!;
      const outgoing = !!fromAccount;
      const { transferId, transactionId } = await createContactTransfer(tx, {
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        contactId: contact.id,
        contactName: contact.name,
        accountId: account.id,
        amount,
        date,
        notes: notes ?? null,
        outgoing,
        obligation: outgoing ? !!expectBack : !!oweBack,
        statementId: statementIdToTag,
      });
      out = {
        id: transferId,
        fromLegId: outgoing ? transactionId : null,
        toLegId: outgoing ? null : transactionId,
      };
    } else {
      // Self-transfer: two transaction legs that link via transferId.
      const t = await tx.transfer.create({
        data: {
          workspaceId: ctx.workspaceId,
          userId: ctx.userId,
          fromAccountId: fromAccount.id,
          toAccountId: toAccount.id,
          amount,
          date,
          notes,
          statementId: statementIdToTag,
          createsObligation: false,
          ...(conversion
            ? {
                fxCurrency: conversion.wallet.currency,
                fxAmount: conversion.fxAmount,
                fxRate: conversion.fxRate,
                cgst: conversion.cgst,
                sgst: conversion.sgst,
              }
            : {}),
        },
      });
      // The wallet-side leg carries the wallet-currency figure so the
      // wallet's statement can show what it actually gained or lost.
      const walletLeg = conversion
        ? { fxAmount: conversion.fxAmount, exchangeRate: conversion.fxRate }
        : null;
      const fromLeg = await tx.transaction.create({
        data: {
          workspaceId: ctx.workspaceId,
          type: TransactionType.TRANSFER,
          amount,
          description: notes ?? (conversionLabel ? `Converted ${conversionLabel}` : "Transfer out"),
          date,
          accountId: fromAccount.id,
          userId: ctx.userId,
          createdByUserId: ctx.userId,
          transferId: t.id,
          ...(walletLeg && fromForeign ? walletLeg : {}),
        },
        select: { id: true },
      });
      const toLeg = await tx.transaction.create({
        data: {
          workspaceId: ctx.workspaceId,
          type: TransactionType.TRANSFER,
          amount,
          description: notes ?? (conversionLabel ? `Converted ${conversionLabel}` : "Transfer in"),
          date,
          accountId: toAccount.id,
          userId: ctx.userId,
          createdByUserId: ctx.userId,
          transferId: t.id,
          ...(walletLeg && toForeign ? walletLeg : {}),
        },
        select: { id: true },
      });
      // GST on the conversion: a real cost, so it's an EXPENSE on the rupee
      // account in its own right (cashflow / P&L see it) rather than being
      // buried in the transfer. `transferId` stays null on purpose — rows
      // with one are treated as legs and skipped by every balance sum. The
      // transfer points at it instead, and owns it: deleting the transfer
      // deletes this row.
      if (conversion && conversionGst > 0) {
        const fee = await tx.transaction.create({
          data: {
            workspaceId: ctx.workspaceId,
            type: TransactionType.EXPENSE,
            amount: conversionGst,
            description: `GST on currency conversion · ${conversionLabel} (CGST ${formatMoney(conversion.cgst, "INR")} + SGST ${formatMoney(conversion.sgst, "INR")})`,
            date,
            categoryId: feeCategoryId,
            accountId: conversion.rupeeAccount.id,
            userId: ctx.userId,
            createdByUserId: ctx.userId,
          },
        });
        await tx.transfer.update({
          where: { id: t.id },
          data: { feeTransactionId: fee.id },
        });
      }
      // Points / cashback used on a card bill: the card is credited for
      // them as INCOME (a benefit, under Cashback / Rewards), so the card's
      // outstanding and available limit drop by the full amount cleared
      // while the paying account only loses `amount`. Not a leg, for the
      // same reason as the GST above; the transfer owns it, and statement
      // math counts it through `rewardAmount` as part of this payment.
      if (reward > 0) {
        const credit = await tx.transaction.create({
          data: {
            workspaceId: ctx.workspaceId,
            type: TransactionType.INCOME,
            kind: TransactionKind.OTHER_INCOME,
            amount: reward,
            description: `Points / cashback used · ${notes || `${toAccount.name} bill payment`}`.slice(0, 200),
            date,
            categoryId: rewardCategoryId,
            accountId: toAccount.id,
            userId: ctx.userId,
            createdByUserId: ctx.userId,
          },
        });
        await tx.transfer.update({
          where: { id: t.id },
          data: { rewardAmount: reward, rewardTransactionId: credit.id },
        });
      }
      out = { id: t.id, fromLegId: fromLeg.id, toLegId: toLeg.id };
    }
    if (inTx) await inTx(tx, out);
    return out;
  });
  if (statementIdToTag) {
    await recomputeStatementPaidAt(statementIdToTag);
  }
  return result;
}

/** The income category points / cashback credits go under — the workspace's own first. */
async function resolveRewardsCategoryId(workspaceId: string): Promise<string | null> {
  const row = await prisma.category.findFirst({
    where: {
      OR: [
        { name: { equals: "Cashback / Rewards", mode: "insensitive" } },
        { name: { contains: "cashback", mode: "insensitive" } },
      ],
      AND: [{ OR: [{ workspaceId }, { workspaceId: null }] }],
      types: { has: "INCOME" },
    },
    orderBy: [{ workspaceId: { sort: "asc", nulls: "last" } }],
    select: { id: true },
  });
  return row?.id ?? null;
}
