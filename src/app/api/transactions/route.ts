import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { assertWorkspaceRecords, requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { canAccessRecord, visibilityFilter } from "@/lib/permissions";
import { transactionCreateSchema } from "@/lib/validators-domain";
import {
  TransactionType,
  MemberChargeType,
  MemberChargeStatus,
  ReminderKind,
  ReminderStatus,
  Prisma,
} from "@/generated/prisma/client";
import {
  advanceDate,
  computeReminderSchedule,
  type PremiumFrequency,
} from "@/lib/reminder-schedule";
import { isForeignWallet } from "@/lib/brokerage";
import {
  BrokerageError,
  assertWalletCanPay,
  walletFxAmount,
} from "@/lib/brokerage-wallet";

function err(e: unknown) {
  if (e instanceof WorkspaceAccessError || e instanceof BrokerageError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  console.error("[transactions]", e);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

/**
 * The kinds that only mean something on a farm. Superset of what
 * transactionCreateSchema accepts (AGRI_INCOME, LEASE_INCOME, FARM_DEV,
 * WAGE, FEED, VACCINATION) — the rest are minted by the farm routes
 * themselves, but they're listed so the check doesn't quietly go stale if
 * the create schema ever widens. Spelled out here because the Zod enum is
 * module-private in validators-domain.
 */
const FARM_TRANSACTION_KINDS = new Set<string>([
  "AGRI_INCOME",
  "LEASE_INCOME",
  "FARM_DEV",
  "WAGE",
  "FEED",
  "VACCINATION",
  "MILK_SALE",
  "EGG_SALE",
  "CONTRACT_PAYOUT",
  "HEALTH_CARE",
]);

export async function GET(request: Request) {
  try {
    const ctx = await requireWorkspace("transactions", "read");
    const session = await auth();
    const url = new URL(request.url);
    const type = url.searchParams.get("type");
    const kind = url.searchParams.get("kind");
    const accountId = url.searchParams.get("accountId");
    const cardId = url.searchParams.get("cardId");
    const beneficiaryContactId = url.searchParams.get("beneficiaryContactId");
    const paidByContactId = url.searchParams.get("paidByContactId");
    const utilityProviderId = url.searchParams.get("utilityProviderId");
    const subscriptionId = url.searchParams.get("subscriptionId");
    const categoryId = url.searchParams.get("categoryId");
    const search = url.searchParams.get("search");
    const limitParam = Number(url.searchParams.get("limit") ?? "50");
    const limit = Math.min(Math.max(limitParam, 1), 200);
    const offsetParam = Number(url.searchParams.get("offset") ?? "0");
    const offset = Math.max(0, Number.isFinite(offsetParam) ? offsetParam : 0);
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");

    const where: Record<string, unknown> = { workspaceId: ctx.workspaceId };
    if (type) where.type = type;
    if (kind) where.kind = kind;
    if (accountId) where.accountId = accountId;
    if (cardId) where.cardId = cardId;
    if (beneficiaryContactId) where.beneficiaryContactId = beneficiaryContactId;
    if (paidByContactId) where.paidByContactId = paidByContactId;
    if (utilityProviderId) where.utilityProviderId = utilityProviderId;
    if (subscriptionId) where.subscriptionId = subscriptionId;
    if (categoryId) where.categoryId = categoryId;
    if (search) {
      where.description = { contains: search, mode: "insensitive" };
    }
    // Date-range filter — both bounds inclusive, applied at the SQL
    // layer. `from` defaults to epoch start, `to` defaults to "now".
    // Skipped entirely when neither is set so an unfiltered listing
    // doesn't pay the cost of a redundant condition.
    if (from || to) {
      const range: { gte?: Date; lte?: Date } = {};
      if (from) range.gte = new Date(from);
      if (to) {
        // Inclusive of the entire end day.
        const end = new Date(to);
        end.setUTCHours(23, 59, 59, 999);
        range.lte = end;
      }
      where.date = range;
    }

    if (ctx.ownOnly) {
      const ownAccountIds = await prisma.account
        .findMany({
          where: {
            workspaceId: ctx.workspaceId,
            ...visibilityFilter(session, true),
          },
          select: { id: true },
        })
        .then((r) => r.map((a) => a.id));
      where.OR = [{ userId: ctx.userId }, { accountId: { in: ownAccountIds } }];
    }

    // Total count (for pagination footer) runs in parallel with the
    // page fetch so the round-trip is single-RTT.
    const [transactions, totalCount] = await Promise.all([
      prisma.transaction.findMany({
        where,
        orderBy: [{ date: "desc" }, { createdAt: "desc" }],
        skip: offset,
        take: limit,
      include: {
        category: {
          select: {
            id: true,
            name: true,
            group: true,
            // Pull the parent so the UI can render "Vehicle › Fuel".
            // Falls back to plain name when parent is null (top-level
            // categories).
            parent: { select: { id: true, name: true } },
          },
        },
        account: { select: { id: true, name: true, kind: true } },
        card: { select: { id: true, name: true } },
        beneficiaryContact: { select: { id: true, name: true } },
        paidByContact: { select: { id: true, name: true } },
        subscription: { select: { id: true, name: true } },
        utilityProvider: { select: { id: true, providerName: true, kind: true } },
        utilityBill: {
          select: {
            id: true,
            dueDate: true,
            providerId: true,
          },
        },
        splits: {
          select: {
            id: true,
            amount: true,
            isRecoverable: true,
            contact: { select: { id: true, name: true } },
            memberCharge: { select: { id: true, status: true, settledAmount: true } },
          },
        },
        // Pull both sides of the transfer so we can label each leg as
        // OUT (this account funded the transfer) or IN (this account
        // received it). Without this the UI shows two identical-looking
        // rows for a self-transfer with no direction cue.
        transfer: {
          select: {
            fromAccountId: true,
            toAccountId: true,
            fromAccount: { select: { id: true, name: true, kind: true } },
            toAccount: { select: { id: true, name: true, kind: true } },
            fromContact: { select: { id: true, name: true } },
            toContact: { select: { id: true, name: true } },
          },
        },
      },
      }),
      prisma.transaction.count({ where }),
    ]);

    // Count active TRANSACTION_RECEIPT attachments per row so the list
    // can render a download icon when at least one exists. Single
    // groupBy keeps it cheap regardless of page size.
    const txnIds = transactions.map((t) => t.id);
    const attachmentCounts = txnIds.length
      ? await prisma.attachment.groupBy({
          by: ["ownerId"],
          where: {
            workspaceId: ctx.workspaceId,
            ownerKind: "TRANSACTION_RECEIPT",
            ownerId: { in: txnIds },
            archivedAt: null,
          },
          _count: true,
        })
      : [];
    const attachmentCountMap = new Map(
      attachmentCounts.map((a) => [a.ownerId, a._count]),
    );

    return NextResponse.json({
      transactions: transactions.map((t) => {
        let transferDirection: "OUT" | "IN" | null = null;
        let transferCounterparty: { name: string; kind: "ACCOUNT" | "CONTACT" } | null = null;
        if (t.transfer && t.accountId) {
          if (t.transfer.fromAccountId === t.accountId) {
            transferDirection = "OUT";
            // Counterparty = the OTHER side. Could be another account or a
            // contact, so check both.
            if (t.transfer.toAccount) {
              transferCounterparty = { name: t.transfer.toAccount.name, kind: "ACCOUNT" };
            } else if (t.transfer.toContact) {
              transferCounterparty = { name: t.transfer.toContact.name, kind: "CONTACT" };
            }
          } else if (t.transfer.toAccountId === t.accountId) {
            transferDirection = "IN";
            if (t.transfer.fromAccount) {
              transferCounterparty = { name: t.transfer.fromAccount.name, kind: "ACCOUNT" };
            } else if (t.transfer.fromContact) {
              transferCounterparty = { name: t.transfer.fromContact.name, kind: "CONTACT" };
            }
          }
        }
        return {
          id: t.id,
          type: t.type,
          kind: t.kind,
          amount: Number(t.amount),
          description: t.description,
          date: t.date.toISOString(),
          category: t.category,
          account: t.account,
          card: t.card,
          beneficiary: t.beneficiaryContact,
          paidByContact: t.paidByContact,
          subscription: t.subscription,
          utilityProvider: t.utilityProvider,
          utilityBill: t.utilityBill
            ? {
                id: t.utilityBill.id,
                providerId: t.utilityBill.providerId,
                dueDate: t.utilityBill.dueDate.toISOString(),
              }
            : null,
          memberChargeType: t.memberChargeType,
          splits: t.splits.map((s) => ({
            id: s.id,
            contact: s.contact,
            amount: Number(s.amount),
            isRecoverable: s.isRecoverable,
            charge: s.memberCharge
              ? {
                  id: s.memberCharge.id,
                  status: s.memberCharge.status,
                  settledAmount: Number(s.memberCharge.settledAmount),
                }
              : null,
          })),
          transferId: t.transferId,
          transferDirection,
          transferCounterparty,
          refundForTransactionId: t.refundForTransactionId,
          eventId: t.eventId,
          vehicleId: t.vehicleId,
          medicalRecordId: t.medicalRecordId,
          hospitalizationStage: t.hospitalizationStage,
          fuelQuantity: t.fuelQuantity == null ? null : Number(t.fuelQuantity),
          fuelUnit: t.fuelUnit,
          fuelOdometer: t.fuelOdometer,
          attachmentCount: attachmentCountMap.get(t.id) ?? 0,
        };
      }),
      pagination: {
        total: totalCount,
        offset,
        limit,
      },
    });
  } catch (e) {
    return err(e);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireWorkspace("transactions", "write");
    const session = await auth();
    const body = await request.json();
    const parsed = transactionCreateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
    }
    const data = parsed.data;

    // "transactions" isn't a farm feature, so requireWorkspace lets this
    // route through with the farm module off — but a stale tab or a
    // hand-rolled POST can still arrive carrying farm linkage. Refuse it
    // outright rather than dropping the tag silently, which would file the
    // money against nothing and leave the user with no way to find it.
    // (Existing farm rows are untouched: this only blocks NEW tags.)
    if (!ctx.farmEnabled) {
      const tagsFarm =
        !!data.workerId ||
        !!data.cropBatchId ||
        !!data.livestockBatchId ||
        // leaseId / leaseScheduleId aren't on transactionCreateSchema today
        // (lease instalments are confirmed from the lease routes), so Zod
        // strips them — read the raw body so a future widening of the
        // schema can't slip past this gate.
        !!body?.leaseId ||
        !!body?.leaseScheduleId ||
        (!!data.kind && FARM_TRANSACTION_KINDS.has(data.kind));
      if (tagsFarm) {
        return NextResponse.json(
          { error: "Farm module is off for this workspace" },
          { status: 400 },
        );
      }
    }

    // Every record the transaction links to has to be this workspace's (a
    // category may also be a shared global one): a foreign loan id would let
    // this row's edits and deletes rewrite another workspace's loan, and a
    // foreign batch, event or category would show up in its reports.
    await assertWorkspaceRecords(ctx.workspaceId, {
      category: data.categoryId,
      loan: data.loanId,
      worker: data.workerId,
      cropBatch: data.cropBatchId,
      livestockBatch: data.livestockBatchId,
      insuranceClaim: data.claimId,
      event: data.eventId,
    });

    // Resolve account vs card. If a card is selected for payment, route the
    // transaction through the card's companion account so balance math works.
    let resolvedAccountId: string | null = data.accountId ?? null;
    const resolvedCardId: string | null = data.cardId ?? null;
    let resolvedCardKind: "DEBIT" | "CREDIT" | null = null;
    if (resolvedCardId) {
      const card = await prisma.card.findUnique({
        where: { id: resolvedCardId },
        select: {
          id: true,
          workspaceId: true,
          accountId: true,
          kind: true,
          ownerUserId: true,
          sharedWithUserIds: true,
        },
      });
      if (!card || card.workspaceId !== ctx.workspaceId) {
        return NextResponse.json({ error: "Card not found" }, { status: 404 });
      }
      if (!canAccessRecord(session, card)) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      resolvedAccountId = card.accountId ?? resolvedAccountId;
      resolvedCardKind = card.kind;
    }

    // Refund-specific validation. The Zod refine() only enforces shape; this
    // checks workspace + ownership + that the linked original is a refundable
    // expense on the same card.
    if (data.kind === "REFUND") {
      if (resolvedCardKind !== "CREDIT") {
        return NextResponse.json(
          { error: "Refunds can only be posted to a credit card" },
          { status: 400 },
        );
      }
      if (data.refundForTransactionId) {
        const original = await prisma.transaction.findUnique({
          where: { id: data.refundForTransactionId },
          select: {
            workspaceId: true,
            type: true,
            cardId: true,
            amount: true,
          },
        });
        if (!original || original.workspaceId !== ctx.workspaceId) {
          return NextResponse.json(
            { error: "Original transaction not found" },
            { status: 404 },
          );
        }
        if (original.type !== "EXPENSE") {
          return NextResponse.json(
            { error: "A refund must reverse an expense" },
            { status: 400 },
          );
        }
        if (original.cardId !== resolvedCardId) {
          return NextResponse.json(
            { error: "Refund must be on the same card as the original purchase" },
            { status: 400 },
          );
        }
      }
    }
    // Kept past the access check: the brokerage rules below need to know
    // what kind of account this is and what currency it holds.
    let resolvedAccount: {
      id: string;
      name: string;
      kind: string;
      currency: string;
    } | null = null;
    if (resolvedAccountId) {
      const account = await prisma.account.findUnique({
        where: { id: resolvedAccountId },
        select: {
          id: true,
          name: true,
          kind: true,
          currency: true,
          workspaceId: true,
          ownerUserId: true,
          sharedWithUserIds: true,
        },
      });
      if (!account || account.workspaceId !== ctx.workspaceId) {
        return NextResponse.json({ error: "Account not found" }, { status: 404 });
      }
      if (!canAccessRecord(session, account)) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      resolvedAccount = account;
    }

    if (data.beneficiaryContactId) {
      const fm = await prisma.contact.findUnique({
        where: { id: data.beneficiaryContactId },
        select: { workspaceId: true },
      });
      if (!fm || fm.workspaceId !== ctx.workspaceId) {
        return NextResponse.json({ error: "Contact not found" }, { status: 404 });
      }
    }

    // Same workspace-scope check for the new "paid by contact" flow —
    // without this, an attacker could POST a transaction with
    // paidByContactId pointing at another workspace's contact, creating
    // a MemberCharge that silently bridges workspaces.
    if (data.paidByContactId) {
      const fm = await prisma.contact.findUnique({
        where: { id: data.paidByContactId },
        select: { workspaceId: true },
      });
      if (!fm || fm.workspaceId !== ctx.workspaceId) {
        return NextResponse.json({ error: "Contact not found" }, { status: 404 });
      }
    }

    // Normalize legacy single-beneficiary input into the splits[] shape so
    // the rest of the handler only deals with one model. A client that posts
    // {beneficiaryContactId, memberChargeType} with no splits[] is treated
    // as a 1-row split for the full amount.
    type SplitInput = {
      contactId: string;
      amount: number;
      sharePercent: number | null;
      isRecoverable: boolean;
      notes: string | null;
    };
    const splits: SplitInput[] =
      data.splits && data.splits.length > 0
        ? data.splits.map((s) => ({
            contactId: s.contactId,
            amount: s.amount,
            sharePercent: s.sharePercent ?? null,
            isRecoverable: s.isRecoverable,
            notes: s.notes ?? null,
          }))
        : data.beneficiaryContactId
          ? [
              {
                contactId: data.beneficiaryContactId,
                amount: data.amount,
                sharePercent: null,
                isRecoverable: data.memberChargeType === "RECOVERABLE",
                notes: null,
              },
            ]
          : [];

    if (splits.length > 0) {
      const ids = Array.from(new Set(splits.map((s) => s.contactId)));
      const found = await prisma.contact.findMany({
        where: { id: { in: ids }, workspaceId: ctx.workspaceId },
        select: { id: true },
      });
      if (found.length !== ids.length) {
        return NextResponse.json({ error: "Unknown contact in splits" }, { status: 400 });
      }
    }

    if (data.medicalRecordId) {
      const record = await prisma.medicalRecord.findUnique({
        where: { id: data.medicalRecordId },
        select: { workspaceId: true },
      });
      if (!record || record.workspaceId !== ctx.workspaceId) {
        return NextResponse.json(
          { error: "Medical record not found" },
          { status: 400 },
        );
      }
    }

    if (data.vehicleId) {
      const vehicle = await prisma.vehicle.findUnique({
        where: { id: data.vehicleId },
        select: { workspaceId: true },
      });
      if (!vehicle || vehicle.workspaceId !== ctx.workspaceId) {
        return NextResponse.json({ error: "Vehicle not found" }, { status: 404 });
      }
    }

    let investmentForUpdate: {
      id: string;
      kind: string;
      amount: number;
      quantity: number | null;
      purchasePrice: number | null;
      purchaseExchangeRate: number | null;
      currency: string | null;
      currentValue: number | null;
      premiumFrequency: string | null;
      nextDueDate: Date | null;
      name: string;
      brokerageAccountId: string | null;
    } | null = null;
    if (data.investmentId) {
      const inv = await prisma.investment.findUnique({
        where: { id: data.investmentId },
      });
      if (!inv || inv.workspaceId !== ctx.workspaceId) {
        return NextResponse.json({ error: "Investment not found" }, { status: 404 });
      }
      if (!canAccessRecord(session, inv)) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      investmentForUpdate = {
        id: inv.id,
        kind: inv.kind,
        amount: Number(inv.amount),
        quantity: inv.quantity == null ? null : Number(inv.quantity),
        purchasePrice: inv.purchasePrice == null ? null : Number(inv.purchasePrice),
        purchaseExchangeRate:
          inv.purchaseExchangeRate == null ? null : Number(inv.purchaseExchangeRate),
        currency: inv.currency,
        currentValue: inv.currentValue == null ? null : Number(inv.currentValue),
        premiumFrequency: inv.premiumFrequency,
        nextDueDate: inv.nextDueDate,
        name: inv.name,
        brokerageAccountId: inv.brokerageAccountId,
      };
    }

    // ── Brokerage wallet rules ─────────────────────────────────────────
    // A holding linked to a brokerage trades through that brokerage's
    // wallet and nowhere else: a BUY is paid from it (and it must hold the
    // money), a SELL lands back in it.
    let walletFx: number | null = null;
    const isWalletTrade =
      !!investmentForUpdate?.brokerageAccountId && !!data.investmentAction;
    if (isWalletTrade) {
      if (
        resolvedCardId ||
        !resolvedAccount ||
        resolvedAccount.id !== investmentForUpdate!.brokerageAccountId
      ) {
        throw new BrokerageError(
          `${investmentForUpdate!.name} is held in a brokerage — ${
            data.investmentAction === "BUY" ? "buy it from" : "sell it into"
          } that brokerage's wallet`,
        );
      }
      walletFx = walletFxAmount(resolvedAccount, data.amount, data.exchangeRate);
      if (data.investmentAction === "BUY") {
        await assertWalletCanPay(resolvedAccount, {
          amountInr: data.amount,
          fxAmount: walletFx,
        });
      }
    } else if (isForeignWallet(resolvedAccount)) {
      // Every row on a foreign-currency wallet needs a wallet-currency
      // amount, and only a trade in one of its own holdings (above) or a
      // conversion (/api/transfers) knows how to produce one. Anything else
      // would move the rupee books but not the wallet.
      throw new BrokerageError(
        `${resolvedAccount!.name}'s wallet is in ${resolvedAccount!.currency} — it only takes conversions and trades in the holdings linked to it`,
      );
    }

    // Idempotency for the reminder-driven premium flow: when a specific
    // reminder is named it must still be UPCOMING. A stale tab, a double
    // submit, or a second workspace member paying the same due would
    // otherwise create a duplicate BUY, double-count the premium in
    // investment.amount, and advance nextDueDate twice (skipping a cycle).
    // Mirrors the "Already processed" guard on /api/reminders/[id]/confirm.
    // (Ad-hoc premium pays with no reminderId aren't deduped — same as any
    // other manually-entered transaction.)
    if (data.reminderId && data.investmentAction === "BUY" && investmentForUpdate) {
      const rem = await prisma.investmentReminder.findFirst({
        where: {
          id: data.reminderId,
          workspaceId: ctx.workspaceId,
          investmentId: investmentForUpdate.id,
          kind: ReminderKind.INSURANCE_PREMIUM,
        },
        select: { status: true },
      });
      if (rem && rem.status !== ReminderStatus.UPCOMING) {
        return NextResponse.json(
          { error: "This premium has already been paid." },
          { status: 400 },
        );
      }
    }

    const txDate = new Date(data.date);

    // Q5: when an expense is split across multiple contacts, the legacy
    // single-beneficiary column is null (the per-contact view reads from
    // TransactionSplit). For a 1-row split we still populate beneficiary
    // + charge link so existing readers keep working unchanged.
    const isSingleSplit = splits.length === 1;
    const primaryContactId = isSingleSplit ? splits[0].contactId : null;
    const hasRecoverableSplit = splits.some((s) => s.isRecoverable);
    // When the user is in the new "Paid by contact" flow there are no
    // splits, but the client still sends an explicit memberChargeType
    // (RECOVERABLE = "I'll pay back" / GIFT = "treat") so the route
    // knows whether to create a USER_OWES MemberCharge. Honor the
    // client's choice when paidByContactId is set; otherwise fall back
    // to derivation from splits (the legacy behavior).
    const derivedChargeType: MemberChargeType =
      data.paidByContactId
        ? ((data.memberChargeType as MemberChargeType | undefined) ??
          MemberChargeType.NONE)
        : splits.length === 0
          ? MemberChargeType.NONE
          : hasRecoverableSplit
            ? MemberChargeType.RECOVERABLE
            : MemberChargeType.GIFT;

    const created = await prisma.$transaction(async (tx) => {
      // Create one MemberCharge per recoverable split.
      const splitCharges: Array<{ index: number; chargeId: string }> = [];
      for (let i = 0; i < splits.length; i++) {
        const s = splits[i];
        if (!s.isRecoverable) continue;
        const mc = await tx.memberCharge.create({
          data: {
            workspaceId: ctx.workspaceId,
            beneficiaryContactId: s.contactId,
            amount: s.amount,
            status: MemberChargeStatus.OUTSTANDING,
          },
        });
        splitCharges.push({ index: i, chargeId: mc.id });
      }

      const txn = await tx.transaction.create({
        data: {
          // Honor client-minted UUID when the form pre-generated one
          // for the instant-upload flow; otherwise Prisma's default.
          ...(data.clientId ? { id: data.clientId } : {}),
          workspaceId: ctx.workspaceId,
          type: data.type as TransactionType,
          kind: data.kind ?? null,
          amount: data.amount,
          description: data.description,
          date: txDate,
          categoryId: data.categoryId ?? null,
          accountId: resolvedAccountId,
          cardId: resolvedCardId,
          workerId: data.workerId ?? null,
          cropBatchId: data.cropBatchId ?? null,
          livestockBatchId: data.livestockBatchId ?? null,
          loanId: data.loanId ?? null,
          investmentId: data.investmentId ?? null,
          investmentAction: data.investmentAction ?? null,
          investmentQty: data.investmentQty ?? null,
          investmentPrice: data.investmentPrice ?? null,
          exchangeRate: data.exchangeRate ?? null,
          fxAmount: walletFx,
          refundForTransactionId: data.refundForTransactionId ?? null,
          beneficiaryContactId: primaryContactId,
          memberChargeType: derivedChargeType,
          paidByContactId: data.paidByContactId ?? null,
          vehicleId: data.vehicleId ?? null,
          claimId: data.claimId ?? null,
          medicalRecordId: data.medicalRecordId ?? null,
          hospitalizationStage: data.hospitalizationStage ?? null,
          eventId: data.eventId ?? null,
          fuelQuantity: data.fuelQuantity ?? null,
          fuelUnit: data.fuelUnit ?? null,
          fuelOdometer: data.fuelOdometer ?? null,
          goldForm: data.goldForm ?? null,
          userId: ctx.userId,
          createdByUserId: ctx.userId,
        },
      });

      if (splits.length > 0) {
        const chargeByIndex = new Map(splitCharges.map((c) => [c.index, c.chargeId]));
        await tx.transactionSplit.createMany({
          data: splits.map((s, i) => ({
            workspaceId: ctx.workspaceId,
            transactionId: txn.id,
            contactId: s.contactId,
            amount: s.amount,
            sharePercent: s.sharePercent,
            isRecoverable: s.isRecoverable,
            memberChargeId: chargeByIndex.get(i) ?? null,
            notes: s.notes,
          })),
        });
      }

      // "Contact paid for me" obligation. When the workspace owner
      // records an expense someone else paid AND wants to settle later,
      // create a MemberCharge with direction=USER_OWES so the contact
      // shows up in the "You owe them" totals on their detail page.
      // GIFT means no obligation — just informational.
      if (
        data.paidByContactId &&
        derivedChargeType === MemberChargeType.RECOVERABLE
      ) {
        await tx.memberCharge.create({
          data: {
            workspaceId: ctx.workspaceId,
            beneficiaryContactId: data.paidByContactId,
            amount: data.amount,
            status: MemberChargeStatus.OUTSTANDING,
            direction: "USER_OWES",
            notes: data.description ?? null,
          },
        });
      }
      // Side effect: update the linked investment's summary fields.
      // BUY adds; SELL subtracts (clamped at 0). currentValue tracks the
      // last-known market value — we don't touch it here.
      // On BUY we also recompute weighted-average purchasePrice (in native
      // currency) and, for USD holdings, weighted-average
      // purchaseExchangeRate. SELL leaves cost basis of remaining shares
      // unchanged (standard accounting convention — proceeds realize gains
      // against the existing avg cost).
      if (investmentForUpdate && data.investmentAction) {
        const sign = data.investmentAction === "BUY" ? 1 : -1;
        const newAmount = Math.max(0, investmentForUpdate.amount + sign * data.amount);
        const qtyDelta = data.investmentQty ?? 0;
        const oldQty = investmentForUpdate.quantity ?? 0;
        const newQty =
          investmentForUpdate.quantity == null && qtyDelta === 0
            ? null
            : Math.max(0, oldQty + sign * qtyDelta);

        const updateData: Prisma.InvestmentUpdateInput = {
          amount: newAmount,
          quantity: newQty,
        };

        if (
          sign === 1 &&
          qtyDelta > 0 &&
          data.investmentPrice != null &&
          newQty != null &&
          newQty > 0
        ) {
          const oldPP = investmentForUpdate.purchasePrice ?? 0;
          const tradePrice = data.investmentPrice;
          const newPP =
            oldQty > 0 && oldPP > 0
              ? (oldQty * oldPP + qtyDelta * tradePrice) / newQty
              : tradePrice;
          updateData.purchasePrice = newPP;

          if (
            investmentForUpdate.currency === "USD" &&
            newAmount > 0 &&
            newPP > 0
          ) {
            // Derived from the cost identity: amount = qty × pp × rate.
            updateData.purchaseExchangeRate = newAmount / (newQty * newPP);
          }
        }

        // ---- Insurance premium side-effects (BUY only) ----
        // Runs before investment.update so nextDueDate reflects the
        // post-payment reminder state. Three steps: (1) confirm the due
        // this payment clears, (2) if paying by EMI, seed the remaining
        // installments as their own reminders, (3) repoint nextDueDate at
        // whatever is genuinely next — the following installment or the
        // next renewal — falling back to advancing one full premium cycle.
        if (
          investmentForUpdate.kind === "INSURANCE" &&
          data.investmentAction === "BUY"
        ) {
          // 1. Confirm the reminder being paid. Prefer the explicit
          //    reminderId from the transaction dialog; otherwise the
          //    earliest still-pending premium reminder for this policy.
          const reminderToConfirm = data.reminderId
            ? await tx.investmentReminder.findFirst({
                where: {
                  id: data.reminderId,
                  workspaceId: ctx.workspaceId,
                  investmentId: investmentForUpdate.id,
                  kind: ReminderKind.INSURANCE_PREMIUM,
                  status: ReminderStatus.UPCOMING,
                },
              })
            : await tx.investmentReminder.findFirst({
                where: {
                  workspaceId: ctx.workspaceId,
                  investmentId: investmentForUpdate.id,
                  kind: ReminderKind.INSURANCE_PREMIUM,
                  status: ReminderStatus.UPCOMING,
                },
                orderBy: { dueDate: "asc" },
              });
          if (reminderToConfirm) {
            await tx.investmentReminder.update({
              where: { id: reminderToConfirm.id },
              data: {
                status: ReminderStatus.CONFIRMED,
                confirmedTransactionId: txn.id,
              },
            });
          }

          // 2. EMI: the paid `amount` is installment #1; seed installments
          //    #2..N as UPCOMING reminders one EMI cycle apart, same amount.
          if (data.premiumEmi && data.premiumEmi.installments > 1) {
            const anchor =
              reminderToConfirm?.dueDate ??
              investmentForUpdate.nextDueDate ??
              txDate;
            // EMI splits ONE premium cycle. Stop the ladder before the next
            // already-scheduled renewal so an over-long plan can't stack a
            // second reminder on a renewal date or spill into the next cycle.
            const nextRenewal = await tx.investmentReminder.findFirst({
              where: {
                workspaceId: ctx.workspaceId,
                investmentId: investmentForUpdate.id,
                kind: ReminderKind.INSURANCE_PREMIUM,
                status: ReminderStatus.UPCOMING,
                dueDate: { gt: anchor },
              },
              orderBy: { dueDate: "asc" },
              select: { dueDate: true },
            });
            const installmentDates = computeReminderSchedule({
              firstDueDate: anchor,
              frequency: data.premiumEmi.frequency as PremiumFrequency,
              count: data.premiumEmi.installments,
            })
              .slice(1) // installment #1 was just paid
              .filter((d) => !nextRenewal || d < nextRenewal.dueDate);
            if (installmentDates.length > 0) {
              await tx.investmentReminder.createMany({
                data: installmentDates.map((d) => ({
                  workspaceId: ctx.workspaceId,
                  investmentId: investmentForUpdate!.id,
                  kind: ReminderKind.INSURANCE_PREMIUM,
                  dueDate: d,
                  amount: data.amount,
                  status: ReminderStatus.UPCOMING,
                })),
              });
            }
          }

          // 3. Repoint nextDueDate at the earliest remaining premium
          //    reminder (next installment or next renewal); if none remain,
          //    advance one full premium cycle so the policy still resurfaces.
          const nextRem = await tx.investmentReminder.findFirst({
            where: {
              workspaceId: ctx.workspaceId,
              investmentId: investmentForUpdate.id,
              kind: ReminderKind.INSURANCE_PREMIUM,
              status: ReminderStatus.UPCOMING,
            },
            orderBy: { dueDate: "asc" },
            select: { dueDate: true },
          });
          if (nextRem) {
            updateData.nextDueDate = nextRem.dueDate;
          } else if (
            investmentForUpdate.nextDueDate &&
            investmentForUpdate.premiumFrequency
          ) {
            const advanced = advanceDate(
              investmentForUpdate.nextDueDate,
              investmentForUpdate.premiumFrequency as PremiumFrequency,
            );
            if (
              advanced.getTime() !== investmentForUpdate.nextDueDate.getTime()
            ) {
              updateData.nextDueDate = advanced;
            }
          }
        }

        await tx.investment.update({
          where: { id: investmentForUpdate.id },
          data: updateData,
        });
      }
      return txn;
    });

    return NextResponse.json({ id: created.id });
  } catch (e) {
    return err(e);
  }
}
