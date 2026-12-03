import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { assertWorkspaceAccount, requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { canAccessRecord } from "@/lib/permissions";
import { reminderConfirmSchema } from "@/lib/validators-domain";
import {
  type Investment,
  type InvestmentReminder,
  ReminderKind,
  ReminderStatus,
  TransactionType,
  InvestmentAction,
  TransactionKind,
} from "@/generated/prisma/client";
import { advanceDate } from "@/lib/reminder-schedule";
import { isForeignWallet } from "@/lib/brokerage";
import { BrokerageError, assertWalletCanPay } from "@/lib/brokerage-wallet";

function err(e: unknown) {
  if (e instanceof WorkspaceAccessError || e instanceof BrokerageError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  console.error("[reminders/confirm]", e);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

/**
 * Confirm a pending reminder. The exact side-effect depends on the kind:
 *   SIP_BUY            → INVESTMENT transaction (BUY), advance investment nextDueDate
 *   INSURANCE_PREMIUM  → INVESTMENT transaction (BUY), advance investment nextDueDate
 *   FD_INTEREST        → INCOME transaction, increase investment.currentValue
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireWorkspace("reminders", "write");
    const session = await auth();
    const { id } = await context.params;
    // Cast to dodge Prisma 7 deep-instantiation quirk on large schemas.
    const reminder = (await (
      prisma.investmentReminder.findUnique as unknown as (a: unknown) => Promise<
        | (InvestmentReminder & { investment: Investment | null })
        | null
      >
    )({
      where: { id },
      include: { investment: true },
    }));
    if (!reminder || reminder.workspaceId !== ctx.workspaceId) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (reminder.status !== "UPCOMING") {
      return NextResponse.json({ error: "Already processed" }, { status: 400 });
    }
    // Subscription / utility-bill reminders have their own pay routes
    // that also handle advance-balance math and schedule rollover. The
    // generic confirm flow would silently mark them confirmed without
    // recording a transaction or advancing the cycle — reject with a
    // clear pointer so the UI can route the user correctly.
    if (reminder.kind === ReminderKind.SUBSCRIPTION_RENEWAL) {
      return NextResponse.json(
        {
          error:
            "Pay this subscription from its detail page so the cycle rolls forward correctly.",
          link: reminder.subscriptionId
            ? `/subscriptions/${reminder.subscriptionId}`
            : "/subscriptions",
        },
        { status: 400 },
      );
    }
    if (reminder.kind === ReminderKind.UTILITY_BILL_DUE) {
      // Look up the bill's provider so we can deep-link to the right page.
      const bill = reminder.utilityBillId
        ? await prisma.utilityBill.findUnique({
            where: { id: reminder.utilityBillId },
            select: { providerId: true },
          })
        : null;
      return NextResponse.json(
        {
          error:
            "Pay this bill from the provider's page so advance balance updates correctly.",
          link: bill?.providerId
            ? `/bills/providers/${bill.providerId}`
            : "/bills",
        },
        { status: 400 },
      );
    }
    if (reminder.kind === ReminderKind.UTILITY_BILL_EXPECTED) {
      // Nothing to confirm — no bill exists yet. Confirming would record
      // a payment for an amount nobody knows. Point at the provider so
      // the user can add the real bill, which clears this prompt.
      return NextResponse.json(
        {
          error:
            "No bill recorded yet. Add the bill from the provider's page — that clears this reminder.",
          link: reminder.utilityProviderId
            ? `/bills/providers/${reminder.utilityProviderId}`
            : "/bills",
        },
        { status: 400 },
      );
    }
    if (reminder.kind === ReminderKind.UTILITY_RECHARGE_DUE) {
      // Prepaid recharges have their own flow (records the payment AND
      // extends validity). The generic confirm would mark it done without
      // either — reject with a pointer to the provider's Recharge action.
      return NextResponse.json(
        {
          error:
            "Recharge this connection from its page so the payment is recorded and validity extended.",
          link: reminder.utilityProviderId
            ? `/bills/providers/${reminder.utilityProviderId}`
            : "/bills",
        },
        { status: 400 },
      );
    }
    const body = await request.json();
    const parsed = reminderConfirmSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
    }

    // An account sent with the payment has to be this workspace's and one
    // the caller may use — balances are summed by account alone.
    await assertWorkspaceAccount(ctx.workspaceId, parsed.data.accountId, session);
    let resolvedAccountId: string | null = parsed.data.accountId ?? null;
    if (parsed.data.cardId) {
      const card = await prisma.card.findUnique({ where: { id: parsed.data.cardId } });
      if (!card || card.workspaceId !== ctx.workspaceId) {
        return NextResponse.json({ error: "Card not found" }, { status: 404 });
      }
      if (!canAccessRecord(session, card)) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      resolvedAccountId = card.accountId ?? resolvedAccountId;
    }
    if (!resolvedAccountId) {
      return NextResponse.json({ error: "Pick an account or card" }, { status: 400 });
    }

    const inv = reminder.investment;
    const fallbackAmount =
      reminder.amount != null
        ? Number(reminder.amount)
        : inv?.premiumAmount != null
          ? Number(inv.premiumAmount)
          : 0;
    const amount = parsed.data.amount ?? fallbackAmount;
    if (!amount || amount <= 0) {
      return NextResponse.json({ error: "Amount required" }, { status: 400 });
    }
    const date = parsed.data.date ? new Date(parsed.data.date) : new Date();

    // A SIP held in a brokerage is bought from that brokerage's wallet,
    // same as any other buy of a linked holding (see /api/transactions).
    // Without this the reminder flow would be the one door left open to
    // paying it from somewhere else.
    if (reminder.kind === ReminderKind.SIP_BUY && inv?.brokerageAccountId) {
      const wallet = await prisma.account.findUnique({
        where: { id: inv.brokerageAccountId },
        select: { id: true, name: true, kind: true, currency: true },
      });
      if (wallet) {
        if (parsed.data.cardId || resolvedAccountId !== wallet.id) {
          throw new BrokerageError(
            `${inv.name} is held in ${wallet.name} — pay this installment from that brokerage's wallet`,
          );
        }
        if (isForeignWallet(wallet)) {
          // No rate travels with a reminder confirm, so there's nothing to
          // turn the rupee amount into a wallet-currency one with.
          throw new BrokerageError(
            `${wallet.name}'s wallet is in ${wallet.currency} — record this buy from the holding instead`,
          );
        }
        await assertWalletCanPay(wallet, { amountInr: amount, fxAmount: null });
      }
    }

    // Units allotted for a SIP instalment, and the NAV they imply. The
    // price is only derived for a rupee holding — `amount` is always INR,
    // so dividing it by units of a USD fund would not be that fund's NAV.
    const units =
      reminder.kind === ReminderKind.SIP_BUY ? (parsed.data.quantity ?? null) : null;
    const unitPrice =
      units != null && (inv?.currency ?? "INR") === "INR" ? amount / units : null;

    await prisma.$transaction(async (tx) => {
      let createdTxnId: string | null = null;

      if (
        reminder.kind === ReminderKind.SIP_BUY ||
        reminder.kind === ReminderKind.INSURANCE_PREMIUM
      ) {
        const txn = await tx.transaction.create({
          data: {
            workspaceId: ctx.workspaceId,
            type: TransactionType.INVESTMENT,
            amount,
            description: `${reminder.kind === "SIP_BUY" ? "SIP buy" : "Premium"} · ${inv?.name ?? ""}${parsed.data.notes ? ` · ${parsed.data.notes}` : ""}`,
            date,
            accountId: resolvedAccountId,
            cardId: parsed.data.cardId ?? null,
            investmentId: inv?.id ?? null,
            investmentAction: InvestmentAction.BUY,
            investmentQty: units,
            investmentPrice: unitPrice,
            userId: ctx.userId,
            createdByUserId: ctx.userId,
          },
        });
        createdTxnId = txn.id;
        // Advance the investment's nextDueDate by its frequency and track
        // cumulative amount invested — and, when the units allotted were
        // given, the units and their weighted-average NAV, exactly as a
        // BUY recorded through /api/transactions does.
        if (inv) {
          const oldQty = Number(inv.quantity ?? 0);
          const oldPrice = Number(inv.purchasePrice ?? 0);
          await tx.investment.update({
            where: { id: inv.id },
            data: {
              amount: Number(inv.amount) + amount,
              ...(inv.premiumFrequency && inv.nextDueDate
                ? { nextDueDate: advanceDate(inv.nextDueDate, inv.premiumFrequency) }
                : {}),
              ...(units != null
                ? {
                    quantity: oldQty + units,
                    ...(unitPrice != null
                      ? {
                          purchasePrice:
                            oldQty > 0 && oldPrice > 0
                              ? (oldQty * oldPrice + units * unitPrice) / (oldQty + units)
                              : unitPrice,
                        }
                      : {}),
                  }
                : {}),
            },
          });
        }
      } else if (reminder.kind === ReminderKind.FD_INTEREST) {
        const txn = await tx.transaction.create({
          data: {
            workspaceId: ctx.workspaceId,
            type: TransactionType.INCOME,
            kind: TransactionKind.INTEREST,
            amount,
            description: `FD interest · ${inv?.name ?? ""}`,
            date,
            accountId: resolvedAccountId,
            cardId: parsed.data.cardId ?? null,
            investmentId: inv?.id ?? null,
            userId: ctx.userId,
            createdByUserId: ctx.userId,
          },
        });
        createdTxnId = txn.id;
        if (inv) {
          await tx.investment.update({
            where: { id: inv.id },
            data: { currentValue: (Number(inv.currentValue ?? inv.amount) + amount) },
          });
        }
      }

      await tx.investmentReminder.update({
        where: { id },
        data: {
          status: ReminderStatus.CONFIRMED,
          confirmedTransactionId: createdTxnId,
        },
      });
    });

    return NextResponse.json({ ok: true });
  } catch (e) {
    return err(e);
  }
}
