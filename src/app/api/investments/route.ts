import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { assertWorkspaceRecords, requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { canAccessRecord, visibilityFilter } from "@/lib/permissions";
import { investmentCreateSchema } from "@/lib/validators-domain";
import { computeReminderSchedule, policyReminderCount } from "@/lib/reminder-schedule";
import {
  BrokerageError,
  assertWalletCanPay,
  loadBrokerageForHolding,
  walletFxAmount,
  type BrokerageAccount,
} from "@/lib/brokerage-wallet";
import {
  InvestmentKind,
  InsurancePolicyType,
  PremiumFrequency,
  TransactionType,
  InvestmentAction,
  ReminderKind,
  ReminderStatus,
  Prisma,
} from "@/generated/prisma/client";

function err(e: unknown) {
  if (e instanceof WorkspaceAccessError || e instanceof BrokerageError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  console.error("[investments]", e);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

export async function GET(request: Request) {
  try {
    const ctx = await requireWorkspace("investments", "read");
    const session = await auth();
    const url = new URL(request.url);
    const kind = url.searchParams.get("kind") as InvestmentKind | null;
    const investments = await prisma.investment.findMany({
      where: {
        workspaceId: ctx.workspaceId,
        ...(kind ? { kind } : {}),
        ...visibilityFilter(session, ctx.ownOnly),
      },
      orderBy: [{ active: "desc" }, { startedAt: "desc" }],
      include: {
        ownerUser: { select: { id: true, name: true } },
        brokerageAccount: { select: { id: true, name: true, currency: true } },
      },
    });
    return NextResponse.json({
      investments: investments.map((i) => ({
        id: i.id,
        kind: i.kind,
        name: i.name,
        institution: i.institution,
        amount: Number(i.amount),
        currentValue: i.currentValue == null ? null : Number(i.currentValue),
        interestRate: i.interestRate == null ? null : Number(i.interestRate),
        compoundingFrequency: i.compoundingFrequency,
        startedAt: i.startedAt.toISOString(),
        maturityAt: i.maturityAt?.toISOString() ?? null,
        // FD / RD: the maturity amount on the receipt. Insurance: the
        // policy's maturity benefit.
        maturityValue: i.maturityValue == null ? null : Number(i.maturityValue),
        active: i.active,
        notes: i.notes,
        symbol: i.symbol,
        quantity: i.quantity == null ? null : Number(i.quantity),
        purchasePrice: i.purchasePrice == null ? null : Number(i.purchasePrice),
        purchaseExchangeRate:
          i.purchaseExchangeRate == null ? null : Number(i.purchaseExchangeRate),
        dividends: i.dividends == null ? null : Number(i.dividends),
        exchange: i.exchange,
        currency: i.currency,
        policyNumber: i.policyNumber,
        policyType: i.policyType,
        premiumAmount: i.premiumAmount == null ? null : Number(i.premiumAmount),
        premiumFrequency: i.premiumFrequency,
        sumAssured: i.sumAssured == null ? null : Number(i.sumAssured),
        nextDueDate: i.nextDueDate?.toISOString() ?? null,
        nominee: i.nominee,
        insuranceStatus: i.insuranceStatus,
        metadata: i.metadata ?? null,
        ownerUser: i.ownerUser,
        // The brokerage this holding sits in, if linked. When set, buys
        // and sells go through that brokerage's wallet and nowhere else.
        brokerageAccountId: i.brokerageAccountId,
        brokerage: i.brokerageAccount,
      })),
    });
  } catch (e) {
    return err(e);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireWorkspace("investments", "write");
    const session = await auth();
    const body = await request.json();
    const parsed = investmentCreateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
    }
    const data = parsed.data;
    // The vehicle a policy or claim is for has to be this workspace's.
    await assertWorkspaceRecords(ctx.workspaceId, { vehicle: data.vehicleId });

    if (data.accountId) {
      const account = await prisma.account.findUnique({ where: { id: data.accountId } });
      if (!account || account.workspaceId !== ctx.workspaceId) {
        return NextResponse.json({ error: "Account not found" }, { status: 404 });
      }
      if (!canAccessRecord(session, account)) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
    }

    // ── Brokerage link ─────────────────────────────────────────────────
    // A holding created inside a brokerage is bought with that brokerage's
    // wallet — that is the whole point of linking it. So the seed BUY
    // ignores the generic payment paths: no split tender, no other
    // account, and the wallet has to actually hold the money.
    let brokerage: BrokerageAccount | null = null;
    let walletFx: number | null = null;
    if (data.brokerageAccountId) {
      brokerage = await loadBrokerageForHolding({
        brokerageAccountId: data.brokerageAccountId,
        workspaceId: ctx.workspaceId,
        session,
        holdingKind: data.kind,
        holdingCurrency: data.currency,
      });
      if (!data.isExisting) {
        if (data.splits && data.splits.length > 0) {
          throw new BrokerageError(
            `${brokerage.name} holdings are paid from its wallet — remove the split payment`,
          );
        }
        if (data.accountId && data.accountId !== brokerage.id) {
          throw new BrokerageError(
            `This holding is in ${brokerage.name} — it can only be bought from that brokerage's wallet`,
          );
        }
        walletFx = walletFxAmount(brokerage, data.amount, data.purchaseExchangeRate);
        await assertWalletCanPay(brokerage, {
          amountInr: data.amount,
          fxAmount: walletFx,
        });
      }
    }
    // Where the seed BUY is paid from: the brokerage's wallet when linked,
    // otherwise whatever account the caller picked.
    const payAccountId = brokerage ? brokerage.id : (data.accountId ?? null);

    // Validate every funding source referenced by splits belongs to this
    // workspace and the caller can spend from it. Done up-front so we don't
    // partially create the holding before failing. The cardId→accountId
    // map is captured here so the $transaction below can route card spends
    // through the card's companion account (kind=CARD), the same way
    // /api/transactions does — without that, the card's outstanding never
    // moves and `availableLimit` stays stale.
    const cardIdToAccountId = new Map<string, string | null>();
    if (data.splits && data.splits.length > 0) {
      const accountIds = [...new Set(data.splits.map((s) => s.accountId).filter(Boolean) as string[])];
      const cardIds = [...new Set(data.splits.map((s) => s.cardId).filter(Boolean) as string[])];
      const [accs, cards] = await Promise.all([
        accountIds.length
          ? prisma.account.findMany({ where: { id: { in: accountIds } } })
          : Promise.resolve([]),
        cardIds.length
          ? prisma.card.findMany({ where: { id: { in: cardIds } } })
          : Promise.resolve([]),
      ]);
      if (accs.length !== accountIds.length || cards.length !== cardIds.length) {
        return NextResponse.json({ error: "Payment source not found" }, { status: 404 });
      }
      for (const a of accs) {
        if (a.workspaceId !== ctx.workspaceId || !canAccessRecord(session, a)) {
          return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
      }
      for (const c of cards) {
        if (c.workspaceId !== ctx.workspaceId || !canAccessRecord(session, c)) {
          return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        cardIdToAccountId.set(c.id, c.accountId);
      }
    }

    const investment = await prisma.$transaction(async (tx) => {
      const inv = await tx.investment.create({
        data: {
          // Adopt the client-minted holding id so documents uploaded
          // against it before save resolve the moment this row exists.
          ...(data.investmentClientId ? { id: data.investmentClientId } : {}),
          workspaceId: ctx.workspaceId,
          ownerUserId: ctx.userId,
          kind: data.kind as InvestmentKind,
          name: data.name,
          // Default the free-text broker label to the linked brokerage so
          // the screens that only show `institution` still name it.
          institution: data.institution || brokerage?.name || undefined,
          brokerageAccountId: brokerage?.id ?? null,
          amount: data.amount,
          currentValue: data.currentValue ?? null,
          interestRate: data.interestRate ?? null,
          compoundingFrequency: data.compoundingFrequency ?? null,
          startedAt: new Date(data.startedAt),
          maturityAt: data.maturityAt ? new Date(data.maturityAt) : null,
          notes: data.notes,
          symbol: data.symbol,
          quantity: data.quantity ?? null,
          purchasePrice: data.purchasePrice ?? null,
          purchaseExchangeRate: data.purchaseExchangeRate ?? null,
          dividends: data.dividends ?? null,
          exchange: data.exchange,
          currency: data.currency ?? "INR",
          policyNumber: data.policyNumber,
          policyType: data.policyType as InsurancePolicyType | undefined,
          premiumAmount: data.premiumAmount ?? null,
          premiumFrequency: data.premiumFrequency as PremiumFrequency | undefined,
          sumAssured: data.sumAssured ?? null,
          nextDueDate: data.nextDueDate ? new Date(data.nextDueDate) : null,
          nominee: data.nominee,
          metadata: (data.metadata as Prisma.InputJsonValue) ?? undefined,
          vehicleId: data.vehicleId ?? null,
          policyTermYears: data.policyTermYears ?? null,
          premiumPayingTermYears: data.premiumPayingTermYears ?? null,
          maturityValue: data.maturityValue ?? null,
          bonusAccrued: data.bonusAccrued ?? null,
          bonusLastRevisedAt: data.bonusLastRevisedAt
            ? new Date(data.bonusLastRevisedAt)
            : null,
          ridersJson:
            data.ridersJson != null
              ? (data.ridersJson as Prisma.InputJsonValue)
              : undefined,
        },
      });

      // Post initial BUY transaction(s) unless it's an already-existing
      // holding. `splits` wins over `accountId`: one BUY per split, each
      // pointing at its own account or card. The Investment row holds the
      // canonical qty/price; per-split txns leave those null since
      // pro-rating is rarely meaningful for split-tender purchases.
      if (!data.isExisting) {
        if (data.splits && data.splits.length > 0) {
          await tx.transaction.createMany({
            data: data.splits.map((s, i) => {
              const cardCompanionAccount = s.cardId
                ? (cardIdToAccountId.get(s.cardId) ?? null)
                : null;
              return {
                workspaceId: ctx.workspaceId,
                type: TransactionType.INVESTMENT,
                amount: s.amount,
                description:
                  data.splits!.length > 1
                    ? `${data.kind} · ${data.name} (${i + 1}/${data.splits!.length})`
                    : `${data.kind} · ${data.name}`,
                date: new Date(data.startedAt),
                accountId: s.accountId ?? cardCompanionAccount,
                cardId: s.cardId ?? null,
                investmentId: inv.id,
                investmentAction: InvestmentAction.BUY,
                goldForm:
                  data.kind === "GOLD" && data.goldForm ? data.goldForm : null,
                userId: ctx.userId,
                createdByUserId: ctx.userId,
              };
            }),
          });
        } else if (payAccountId) {
          await tx.transaction.create({
            data: {
              // Use the client-minted UUID so receipts the user
              // uploaded against `clientId` (instant-upload) link to
              // this seed BUY transaction without a second round trip.
              // Only valid in the single-account path — split-tender
              // creates many txns, none of which is THE one to anchor.
              ...(data.clientId ? { id: data.clientId } : {}),
              workspaceId: ctx.workspaceId,
              type: TransactionType.INVESTMENT,
              amount: data.amount,
              description: `${data.kind} · ${data.name}`,
              date: new Date(data.startedAt),
              accountId: payAccountId,
              investmentId: inv.id,
              investmentAction: InvestmentAction.BUY,
              investmentQty: data.quantity ?? null,
              investmentPrice: data.purchasePrice ?? null,
              // Foreign-currency wallet: what this buy took out of it, in
              // its own currency, and the rate that ties it to `amount`.
              ...(walletFx != null
                ? {
                    fxAmount: walletFx,
                    exchangeRate: data.purchaseExchangeRate ?? null,
                  }
                : {}),
              goldForm: data.kind === "GOLD" && data.goldForm ? data.goldForm : null,
              userId: ctx.userId,
              createdByUserId: ctx.userId,
            },
          });
        }
      }

      // Generate upcoming reminders for SIP + INSURANCE + FD maturity.
      if (data.kind === "SIP" && data.premiumFrequency && data.nextDueDate) {
        const dates = computeReminderSchedule({
          firstDueDate: new Date(data.nextDueDate),
          frequency: data.premiumFrequency as PremiumFrequency,
          count: 12,
        });
        await tx.investmentReminder.createMany({
          data: dates.map((d) => ({
            workspaceId: ctx.workspaceId,
            investmentId: inv.id,
            kind: ReminderKind.SIP_BUY,
            dueDate: d,
            amount: data.premiumAmount ?? data.amount,
            status: ReminderStatus.UPCOMING,
          })),
        });
      }
      if (data.kind === "INSURANCE" && data.premiumFrequency && data.nextDueDate) {
        // Seed the full premium-paying schedule (capped at 600). For a
        // 20-year endowment paid monthly, that's 240 reminders; for an
        // unlimited-term health policy it's 24. Renewal regenerates.
        const firstDue = new Date(data.nextDueDate);
        const count = policyReminderCount({
          frequency: data.premiumFrequency as PremiumFrequency,
          firstDueDate: firstDue,
          premiumPayingTermYears: data.premiumPayingTermYears,
          policyTermYears: data.policyTermYears,
          maturityAt: data.maturityAt ? new Date(data.maturityAt) : null,
        });
        const dates = computeReminderSchedule({
          firstDueDate: firstDue,
          frequency: data.premiumFrequency as PremiumFrequency,
          count,
        });
        await tx.investmentReminder.createMany({
          data: dates.map((d) => ({
            workspaceId: ctx.workspaceId,
            investmentId: inv.id,
            kind: ReminderKind.INSURANCE_PREMIUM,
            dueDate: d,
            amount: data.premiumAmount ?? null,
            status: ReminderStatus.UPCOMING,
          })),
        });
      }
      if (data.kind === "FD" && data.maturityAt) {
        await tx.investmentReminder.create({
          data: {
            workspaceId: ctx.workspaceId,
            investmentId: inv.id,
            kind: ReminderKind.FD_INTEREST,
            dueDate: new Date(data.maturityAt),
            amount: null,
            status: ReminderStatus.UPCOMING,
          },
        });
      }

      return inv;
    });

    return NextResponse.json({ id: investment.id });
  } catch (e) {
    return err(e);
  }
}
