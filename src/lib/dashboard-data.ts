import { prisma } from "@/lib/prisma";
import { computeAccountBalance } from "@/lib/account-balance";
import {
  PAYMENT_CLEARED_SELECT,
  paymentCleared,
  sumCleared,
  untaggedPaymentsToCard,
} from "@/lib/card-statement-service";
import { counterpartyName } from "@/lib/loan-direction";
import { interestExpectedSince } from "@/lib/hand-loan-interest";
import { isDepositKind, valueHolding } from "@/lib/investment-valuation";

export type Due = {
  id: string;
  source: "REMINDER" | "LOAN" | "LEASE" | "CARD_STATEMENT";
  kind: string;
  label: string;
  dueDate: string;
  amount: number | null;
  /** Original bill total — only set on entries that have been partially
   * paid, so the UI can render "X paid of Y". */
  total?: number;
  paid?: number;
  href: string;
  /** Deep link that opens the relevant Pay/Confirm dialog on the detail
   * page. UI shows a Pay button when present. */
  payHref?: string;
};

/**
 * Money expected to come IN. Kept out of `Due[]` on purpose: a receivable in
 * that list would inflate the payables total, `nextMonthBreakdown.loans`, and
 * the "paid against this month's dues" progress bar.
 */
export type ExpectedInflow = {
  id: string;
  source: "LOAN";
  kind: string;
  label: string;
  dueDate: string;
  /**
   * Always null — the whole point of an ad-hoc hand loan is that the amount
   * isn't fixed, so quoting one would be a fabrication. `estimate` carries the
   * rate-derived hint instead, and the UI labels it "est.".
   */
  amount: null;
  estimate: number | null;
  href: string;
  payHref?: string;
};

export type SettledItem = {
  id: string;
  source: "CARD_STATEMENT" | "LOAN" | "LEASE" | "REMINDER";
  kind: string;
  label: string;
  amount: number;
  paidAt: string;
  href: string;
};

export type ExpiringDocument = {
  id: string;
  kind: "RC" | "FC" | "PUC" | "ROAD_TAX" | "INSURANCE_COPY" | "OTHER";
  label: string | null;
  expiryAt: string;
  daysLeft: number;
  vehicle: { id: string; name: string; registrationNo: string | null };
};

export type MaturingPolicy = {
  id: string;
  name: string;
  policyType: string | null;
  institution: string | null;
  policyNumber: string | null;
  maturityAt: string;
  daysLeft: number;
  maturityValue: number | null;
  sumAssured: number | null;
};

export type DashboardStats = {
  period: { start: string; end: string; income: number; expense: number; net: number };
  /** Today's money in / money out. "Today" is the CLIENT's local
   *  calendar day (passed up by the dashboard; server UTC day as the
   *  fallback) — transaction dates store as UTC midnight of the picked
   *  date string, so that window captures exactly the rows dated with
   *  the user's today. Same semantics as `period`: INCOME vs EXPENSE
   *  with transfer legs excluded. Independent of the period filter. */
  today: { credit: number; debit: number; net: number };
  netWorth: number;
  /** Spendable cash: bank + cash + wallet. Excludes brokerage wallets. */
  liquid: number;
  /**
   * Cash parked in brokerage wallets, in INR (a foreign wallet at what it
   * cost to fund). Counted in `netWorth` — moving money into a wallet
   * doesn't make you poorer — but kept out of `liquid`, which the
   * dashboard reads as "what can pay this month's dues".
   */
  brokerageCash: number;
  /**
   * Market Investments tile — limited to STOCK / MUTUAL_FUND / SIP. These
   * have a measurable mark-to-market and are commonly referred to as
   * "investments" in casual conversation. Other holdings (FD / RD / GOLD /
   * INSURANCE / OTHER) live on a separate tile so the headline figure
   * isn't a mixed-asset blob.
   */
  investedAmount: number;
  investedCurrent: number;
  /** FD / RD / GOLD / INSURANCE / OTHER — sum of cost basis. */
  otherHoldingsAmount: number;
  /** FD / RD / GOLD / INSURANCE / OTHER — sum of currentValue (falls back to cost). */
  otherHoldingsCurrent: number;
  cardOutstanding: number;
  /** Open principal on money BORROWED — a liability. Keeps its original
   *  meaning, so the existing Loans tile is unaffected by lent loans. */
  loanOutstanding: number;
  /** Open principal on money LENT out — a receivable, so it ADDS to net
   *  worth. Reported separately, never netted against `loanOutstanding`. */
  loansLentOutstanding: number;
  /** Outstanding from OWED_TO_USER charges (others owe the workspace owner).
   *  Asset side of the net-worth equation. */
  chargesOutstanding: number;
  /** Outstanding from USER_OWES charges (owner owes contacts). Liability
   *  side — counted against net worth. */
  chargesIOwe: number;
  /** Contacts' money parked with the workspace as advance credit. A
   *  liability: it's spendable on their behalf or returnable, not ours. */
  advanceHeld: number;
  /** Workspace money parked with contacts. A receivable. Never netted
   *  against `advanceHeld` — both sides can be live at once. */
  advancePaid: number;
};

export type DashboardCashflow = {
  dues: Due[];
  /** Interest / principal you're due to collect on money you lent out. */
  expectedInflows: ExpectedInflow[];
  settled: SettledItem[];
  currentMonthDueGross: number;
  currentMonthDuePaid: number;
  currentMonthDueRemaining: number;
  /** Current-month dues excluding CARD_STATEMENT entries, so the Liquid
   * tile can subtract `cardOutstanding` (which already reflects every
   * card charge, billed or not) without double-counting card bills. */
  currentMonthNonCardDueRemaining: number;
  /** Insurance premiums due this month (subset of currentMonthDueRemaining).
   * Surfaced so the Upcoming Dues section can flag the insurance subtotal. */
  currentMonthInsuranceDue: number;
  /**
   * Next month's projected outflow — always populated regardless of the
   * current-month-only display filter. Breakdown lets the dashboard tile
   * show a Cards · Insurance · Loans · Leases tooltip.
   */
  nextMonthDue: number;
  nextMonthBreakdown: {
    cards: number;
    insurance: number;
    loans: number;
    leases: number;
  };
};

/**
 * Top tiles — balance-sheet snapshot. Fast: a handful of aggregates
 * plus per-account balance computations. No query depends on date
 * windows beyond the user's selected period filter for income/expense.
 */
export async function getDashboardStats(args: {
  workspaceId: string;
  periodStart: Date;
  periodEnd: Date;
  periodFilter: { gte: Date; lt: Date };
  /** UTC midnight of the CLIENT's local calendar day. Without it the
   *  window falls back to the server's UTC day, which shows an IST user
   *  yesterday's rows between local 00:00 and 05:30. */
  todayStart?: Date;
}): Promise<DashboardStats> {
  const { workspaceId, periodStart, periodEnd, periodFilter } = args;

  const todayStart =
    args.todayStart ??
    (() => {
      const d = new Date();
      d.setUTCHours(0, 0, 0, 0);
      return d;
    })();
  const todayFilter = {
    gte: todayStart,
    lt: new Date(todayStart.getTime() + 86400000),
  };

  const [
    accounts,
    activeLoans,
    investmentsTotal,
    outstandingCharges,
    monthIncomeAgg,
    monthExpenseAgg,
    todayIncomeAgg,
    todayExpenseAgg,
    advanceAgg,
  ] = await Promise.all([
    prisma.account.findMany({
      where: { workspaceId },
      select: { id: true, kind: true },
    }),
    // Grouped by direction so net worth can treat a LENT loan's outstanding as
    // an asset (they owe you) and a BORROWED one as a liability — the same
    // split MemberCharge already uses for OWED_TO_USER / USER_OWES below.
    prisma.loan.groupBy({
      by: ["direction"],
      where: { workspaceId, active: true },
      _sum: { outstanding: true },
    }),
    // Row by row rather than grouped: a deposit's value has to be worked
    // out from its own rate and dates (see below).
    prisma.investment.findMany({
      where: { workspaceId, active: true },
      select: {
        kind: true,
        amount: true,
        currentValue: true,
        interestRate: true,
        compoundingFrequency: true,
        startedAt: true,
        maturityAt: true,
        maturityValue: true,
        premiumAmount: true,
      },
    }),
    // Aggregate by direction so net worth can treat OWED_TO_USER as an
    // asset (people owe me) and USER_OWES as a liability (I owe them).
    prisma.memberCharge.groupBy({
      by: ["direction"],
      where: { workspaceId, status: { in: ["OUTSTANDING", "PARTIAL"] } },
      _sum: { amount: true, settledAmount: true },
    }),
    prisma.transaction.aggregate({
      where: {
        workspaceId,
        type: "INCOME",
        date: periodFilter,
        transferId: null,
      },
      _sum: { amount: true },
    }),
    prisma.transaction.aggregate({
      where: {
        workspaceId,
        type: "EXPENSE",
        date: periodFilter,
        transferId: null,
      },
      _sum: { amount: true },
    }),
    prisma.transaction.aggregate({
      where: {
        workspaceId,
        type: "INCOME",
        date: todayFilter,
        transferId: null,
      },
      _sum: { amount: true },
    }),
    prisma.transaction.aggregate({
      where: {
        workspaceId,
        type: "EXPENSE",
        date: todayFilter,
        transferId: null,
      },
      _sum: { amount: true },
    }),
    // Advance credit held both ways. Their money parked with us is a
    // liability (we owe it back or must spend it on their behalf); ours
    // parked with them is a receivable.
    prisma.contact.aggregate({
      where: { workspaceId },
      _sum: { advanceHeld: true, advancePaid: true },
    }),
  ]);

  const balances = await Promise.all(
    accounts.map((a) => computeAccountBalance(a.id)),
  );
  const accountKindById = new Map(accounts.map((a) => [a.id, a.kind]));
  let liquid = 0;
  let cardOutstanding = 0;
  let brokerageCash = 0;
  for (const b of balances) {
    const kind = accountKindById.get(b.accountId);
    if (kind === "CARD") cardOutstanding += b.balance;
    else if (kind === "BROKERAGE") brokerageCash += b.balance;
    else liquid += b.balance;
  }

  let loanOutstanding = 0; // BORROWED — liability
  let loansLentOutstanding = 0; // LENT — receivable
  for (const row of activeLoans) {
    const sum = Number(row._sum.outstanding ?? 0);
    if (row.direction === "LENT") loansLentOutstanding += sum;
    else loanOutstanding += sum;
  }
  // Split market-traded holdings (Market Investments tile) from the rest
  // (Other Holdings small card). Net worth includes BOTH — only the
  // dashboard presentation is split.
  const MARKET_KINDS = new Set(["STOCK", "MUTUAL_FUND", "SIP"]);
  let investedAmount = 0;
  let investedCurrent = 0;
  let otherHoldingsAmount = 0;
  let otherHoldingsCurrent = 0;
  for (const row of investmentsTotal) {
    const amt = Number(row.amount);
    const stored = row.currentValue == null ? null : Number(row.currentValue);
    // A deposit's interest accrues every day but no stored column tracks
    // it, so it is valued with the module the investments page uses —
    // this tile and net worth then agree with that page. Everything else
    // is its stored value, else cost; stocks and funds are marked to
    // market on the client.
    const cur = isDepositKind(row.kind)
      ? valueHolding({
          kind: row.kind,
          amount: amt,
          currentValue: stored,
          interestRate: row.interestRate == null ? null : Number(row.interestRate),
          compoundingFrequency: row.compoundingFrequency,
          startedAt: row.startedAt,
          maturityAt: row.maturityAt,
          maturityValue: row.maturityValue == null ? null : Number(row.maturityValue),
          premiumAmount: row.premiumAmount == null ? null : Number(row.premiumAmount),
        }).current
      : (stored ?? amt);
    if (MARKET_KINDS.has(row.kind)) {
      investedAmount += amt;
      investedCurrent += cur;
    } else {
      otherHoldingsAmount += amt;
      otherHoldingsCurrent += cur;
    }
  }
  // Split outstanding by direction. OWED_TO_USER counts as an asset
  // (people owe the workspace owner); USER_OWES counts as a liability
  // (the owner owes contacts).
  let owedToUserRemaining = 0;
  let userOwesRemaining = 0;
  for (const row of outstandingCharges) {
    const remaining =
      Number(row._sum.amount ?? 0) - Number(row._sum.settledAmount ?? 0);
    if (row.direction === "USER_OWES") userOwesRemaining += remaining;
    else owedToUserRemaining += remaining;
  }
  // Legacy alias — many existing UI consumers read `chargesOutstanding`
  // as "what others owe me". Keep that semantic so the tile doesn't
  // break; the new `userOwesRemaining` is surfaced separately.
  const chargesOutstanding = owedToUserRemaining;
  const advanceHeld = Number(advanceAgg._sum.advanceHeld ?? 0);
  const advancePaid = Number(advanceAgg._sum.advancePaid ?? 0);
  const netWorth =
    liquid +
    brokerageCash +
    investedCurrent +
    otherHoldingsCurrent +
    owedToUserRemaining +
    loansLentOutstanding +
    advancePaid -
    cardOutstanding -
    loanOutstanding -
    userOwesRemaining -
    advanceHeld;
  const income = Number(monthIncomeAgg._sum.amount ?? 0);
  const expense = Number(monthExpenseAgg._sum.amount ?? 0);
  const todayCredit = Number(todayIncomeAgg._sum.amount ?? 0);
  const todayDebit = Number(todayExpenseAgg._sum.amount ?? 0);

  return {
    period: {
      start: periodStart.toISOString(),
      end: periodEnd.toISOString(),
      income,
      expense,
      net: income - expense,
    },
    today: {
      credit: todayCredit,
      debit: todayDebit,
      net: todayCredit - todayDebit,
    },
    netWorth,
    liquid,
    brokerageCash,
    investedAmount,
    investedCurrent,
    otherHoldingsAmount,
    otherHoldingsCurrent,
    cardOutstanding,
    loanOutstanding,
    loansLentOutstanding,
    chargesOutstanding,
    chargesIOwe: userOwesRemaining,
    advanceHeld,
    advancePaid,
  };
}

type LiquidKind = "BANK" | "CASH" | "WALLET";

export type LiquidAccountEntry = {
  id: string;
  name: string;
  balance: number;
};

export type LiquidByMemberRow = {
  userId: string;
  name: string;
  email: string | null;
  kinds: Record<LiquidKind, { accounts: LiquidAccountEntry[]; subtotal: number }>;
  total: number;
};

export type LiquidByMember = {
  rows: LiquidByMemberRow[];
  grandTotal: number;
};

/**
 * Per-member breakdown of liquid balances — expanded view under the
 * dashboard's Liquid tile. Only BANK/CASH/WALLET accounts that are
 * active and have an `ownerUserId` are included; unowned/contact-owned
 * accounts are surfaced via the tile's headline total minus this
 * function's `grandTotal` (rendered as "Unassigned" in the UI).
 *
 * Shape: a fixed 3-column layout grouped by account kind. Each cell
 * lists the member's individual accounts of that kind with their
 * balances; this stays stable regardless of which banks different
 * members use.
 */
export async function getLiquidByMember(args: {
  workspaceId: string;
}): Promise<LiquidByMember> {
  const accounts = await prisma.account.findMany({
    where: {
      workspaceId: args.workspaceId,
      active: true,
      kind: { in: ["BANK", "CASH", "WALLET"] },
      ownerUserId: { not: null },
    },
    select: {
      id: true,
      name: true,
      kind: true,
      ownerUserId: true,
      ownerUser: { select: { id: true, name: true, email: true } },
    },
  });

  const balances = await Promise.all(
    accounts.map((a) => computeAccountBalance(a.id)),
  );
  const balanceById = new Map(balances.map((b) => [b.accountId, b.balance]));

  const byUser = new Map<string, LiquidByMemberRow>();
  for (const a of accounts) {
    if (!a.ownerUser) continue;
    const userId = a.ownerUser.id;
    let row = byUser.get(userId);
    if (!row) {
      row = {
        userId,
        name: a.ownerUser.name ?? a.ownerUser.email ?? "Unnamed",
        email: a.ownerUser.email,
        kinds: {
          BANK: { accounts: [], subtotal: 0 },
          CASH: { accounts: [], subtotal: 0 },
          WALLET: { accounts: [], subtotal: 0 },
        },
        total: 0,
      };
      byUser.set(userId, row);
    }
    const kind = a.kind as LiquidKind;
    const balance = balanceById.get(a.id) ?? 0;
    row.kinds[kind].accounts.push({ id: a.id, name: a.name, balance });
    row.kinds[kind].subtotal += balance;
    row.total += balance;
  }

  const rows = [...byUser.values()];
  for (const row of rows) {
    (Object.keys(row.kinds) as LiquidKind[]).forEach((k) => {
      row.kinds[k].accounts.sort((x, y) => y.balance - x.balance);
    });
  }
  rows.sort((a, b) => b.total - a.total);

  const grandTotal = rows.reduce((sum, r) => sum + r.total, 0);
  return { rows, grandTotal };
}

/**
 * Cashflow — upcoming dues + settled-this-month list + monthly totals.
 * Heavier: pulls payment history from every source (cards, loans,
 * leases, reminders) and assembles the chronological dues list across
 * all card paths (materialised statement / manual override / computed).
 *
 * `farmEnabled` masks the lease side only. The caller's feature is
 * "dashboard", which isn't farm-gated, so lease money would otherwise keep
 * flowing into the response for a workspace that runs no farm.
 */
export async function getDashboardCashflow(args: {
  workspaceId: string;
  today: Date;
  windowEnd: Date;
  monthStart: Date;
  nextMonthBegin: Date;
  isNearMonthEnd: boolean;
  farmEnabled: boolean;
}): Promise<DashboardCashflow> {
  const {
    workspaceId,
    today,
    windowEnd,
    monthStart,
    nextMonthBegin,
    isNearMonthEnd,
    farmEnabled,
  } = args;
  const wsId = workspaceId;

  const [
    accounts,
    upcomingReminders,
    upcomingLoanDues,
    upcomingLeaseDues,
    upcomingCardBills,
    cardStatementsTouchedThisMonth,
    untaggedCardPaymentsThisMonth,
    loanPaymentsThisMonth,
    loanReceiptsThisMonth,
    leasePaymentsThisMonth,
    confirmedRemindersThisMonth,
  ] = await Promise.all([
    prisma.account.findMany({
      where: { workspaceId: wsId },
      select: {
        id: true,
        kind: true,
        name: true,
        statementDate: true,
        gracePeriod: true,
        nextBillDue: true,
        nextBillAmount: true,
        linkedCard: { select: { id: true } },
      },
    }),
    prisma.investmentReminder.findMany({
      where: { workspaceId: wsId, status: "UPCOMING", dueDate: { lte: windowEnd } },
      orderBy: { dueDate: "asc" },
      take: 20,
      include: {
        investment: { select: { name: true, kind: true } },
        loan: {
          select: {
            lender: true,
            kind: true,
            lenderContact: { select: { name: true } },
          },
        },
        subscription: { select: { id: true, name: true } },
        utilityBill: {
          select: {
            id: true,
            provider: { select: { id: true, providerName: true } },
          },
        },
      },
    }),
    prisma.loan.findMany({
      where: {
        workspaceId: wsId,
        active: true,
        // No lower bound. An EMI whose due date has passed is still owed, and
        // the Overdue group on the dashboard exists to show it — with
        // `gte: today` a missed (or stale) due silently dropped off the list
        // instead. Reminders, card statements and the notifications bell
        // already keep their overdue rows; ascending order puts these first.
        nextDueDate: { lte: windowEnd },
      },
      orderBy: { nextDueDate: "asc" },
      take: 20,
      select: {
        id: true,
        lender: true,
        kind: true,
        source: true,
        direction: true,
        repaymentMode: true,
        emiAmount: true,
        nextDueDate: true,
        startedAt: true,
        outstanding: true,
        interestRate: true,
        interestCadence: true,
        lenderContact: { select: { name: true } },
        borrower: true,
        borrowerContact: { select: { name: true } },
        // Only needed for the lent-loan interest estimate; a handful of rows
        // per loan at most (take: 20 loans above).
        ledgerEntries: {
          where: { kind: "REPAYMENT" },
          select: {
            paidAt: true,
            principalAmount: true,
            interestAmount: true,
            periodTo: true,
          },
        },
      },
    }),
    // A lease only ever sits on a crop or livestock batch, so with the farm
    // module off there is nothing here to bill. Skipping the query (rather
    // than filtering the rows later) keeps every lease loop below a no-op
    // without touching a single stored row.
    farmEnabled
      ? prisma.leasePaymentSchedule.findMany({
          where: {
            status: "UPCOMING",
            dueDate: { gte: today, lte: windowEnd },
            lease: { workspaceId: wsId },
          },
          orderBy: { dueDate: "asc" },
          take: 20,
          include: {
            lease: {
              select: {
                id: true,
                direction: true,
                lessorName: true,
                lesseeName: true,
                lessorContact: { select: { name: true } },
                lesseeContact: { select: { name: true } },
              },
            },
          },
        })
      : [],
    prisma.cardStatement.findMany({
      where: { workspaceId: wsId, paidAt: null, dueDate: { lte: windowEnd } },
      orderBy: { dueDate: "asc" },
      take: 20,
      include: {
        account: {
          select: {
            id: true,
            name: true,
            linkedCard: { select: { id: true } },
          },
        },
        payments: { select: PAYMENT_CLEARED_SELECT },
      },
    }),
    prisma.cardStatement.findMany({
      where: {
        workspaceId: wsId,
        OR: [
          { paidAt: { gte: monthStart, lt: nextMonthBegin } },
          { payments: { some: { date: { gte: monthStart, lt: nextMonthBegin } } } },
        ],
      },
      orderBy: { dueDate: "desc" },
      take: 50,
      include: {
        account: {
          select: {
            id: true,
            name: true,
            linkedCard: { select: { id: true } },
          },
        },
        payments: { select: { ...PAYMENT_CLEARED_SELECT, date: true } },
      },
    }),
    prisma.transfer.findMany({
      where: {
        workspaceId: wsId,
        statementId: null,
        toAccount: { kind: "CARD" },
        date: { gte: monthStart, lt: nextMonthBegin },
      },
      orderBy: { date: "desc" },
      take: 50,
      select: {
        id: true,
        amount: true,
        rewardAmount: true,
        date: true,
        toAccount: {
          select: {
            id: true,
            name: true,
            linkedCard: { select: { id: true } },
          },
        },
      },
    }),
    prisma.transaction.findMany({
      where: {
        workspaceId: wsId,
        type: "EXPENSE",
        kind: "LOAN_PAYMENT",
        date: { gte: monthStart, lt: nextMonthBegin },
        transferId: null,
        // A LENT loan's disbursement is also an EXPENSE + LOAN_PAYMENT, but it
        // is money going OUT to create a receivable, not a repayment. Counting
        // it here would inflate `loanPaidThisMonth` and make the dashboard
        // report this month's dues as partly settled by it.
        NOT: { loan: { direction: "LENT" } },
      },
      orderBy: { date: "desc" },
      take: 50,
      select: {
        id: true,
        amount: true,
        date: true,
        loanId: true,
        loan: {
          select: {
            id: true,
            lender: true,
            source: true,
            direction: true,
            repaymentMode: true,
            borrower: true,
            lenderContact: { select: { name: true } },
            borrowerContact: { select: { name: true } },
          },
        },
      },
    }),
    // Money that came back IN on loans you lent out. Surfaced in recent
    // activity only — deliberately NOT folded into `loanPaidThisMonth`, which
    // measures payables settled.
    prisma.transaction.findMany({
      where: {
        workspaceId: wsId,
        type: "INCOME",
        kind: { in: ["LOAN_PAYMENT", "INTEREST"] },
        date: { gte: monthStart, lt: nextMonthBegin },
        transferId: null,
        loan: { direction: "LENT" },
      },
      orderBy: { date: "desc" },
      take: 50,
      select: {
        id: true,
        amount: true,
        date: true,
        loanId: true,
        loan: {
          select: {
            id: true,
            lender: true,
            source: true,
            direction: true,
            repaymentMode: true,
            borrower: true,
            lenderContact: { select: { name: true } },
            borrowerContact: { select: { name: true } },
          },
        },
      },
    }),
    // Farm off — see the lease-schedule note above. Historical lease
    // transactions stay on record and keep rendering everywhere else; they
    // just stop feeding the dashboard's paid/settled figures.
    farmEnabled
      ? prisma.transaction.findMany({
          where: {
            workspaceId: wsId,
            leaseScheduleId: { not: null },
            date: { gte: monthStart, lt: nextMonthBegin },
          },
          orderBy: { date: "desc" },
          take: 50,
          select: {
            id: true,
            amount: true,
            date: true,
            leaseSchedule: {
              select: {
                id: true,
                lease: {
                  select: {
                    id: true,
                    direction: true,
                    lessorName: true,
                    lesseeName: true,
                    lessorContact: { select: { name: true } },
                    lesseeContact: { select: { name: true } },
                  },
                },
              },
            },
          },
        })
      : [],
    prisma.investmentReminder.findMany({
      where: {
        workspaceId: wsId,
        status: "CONFIRMED",
        confirmedTransaction: { date: { gte: monthStart, lt: nextMonthBegin } },
      },
      orderBy: { dueDate: "desc" },
      take: 50,
      select: {
        id: true,
        amount: true,
        investment: { select: { name: true } },
        loan: {
          select: { lender: true, lenderContact: { select: { name: true } } },
        },
        confirmedTransaction: { select: { date: true } },
      },
    }),
  ]);

  // Card balance per CARD account — needed for the computed-fallback
  // path when no materialised CardStatement exists.
  const cardBalances = await Promise.all(
    accounts.filter((a) => a.kind === "CARD").map((a) => computeAccountBalance(a.id)),
  );

  // ── PAID THIS MONTH ────────────────────────────────────────────────
  let cardPaidThisMonth = 0;
  for (const s of cardStatementsTouchedThisMonth) {
    const paidThisMonth = s.payments
      .filter((p) => p.date >= monthStart && p.date < nextMonthBegin)
      .reduce((acc, p) => acc + paymentCleared(p), 0);
    cardPaidThisMonth += paidThisMonth;
  }
  for (const t of untaggedCardPaymentsThisMonth) {
    cardPaidThisMonth += paymentCleared(t);
  }
  const loanPaidThisMonth = loanPaymentsThisMonth.reduce(
    (acc, t) => acc + Number(t.amount),
    0,
  );
  const leasePaidThisMonth = leasePaymentsThisMonth.reduce(
    (acc, t) => acc + Number(t.amount),
    0,
  );
  let reminderPaidThisMonth = 0;
  for (const r of confirmedRemindersThisMonth) {
    if (r.amount != null) reminderPaidThisMonth += Number(r.amount);
  }
  const currentMonthDuePaid =
    cardPaidThisMonth +
    loanPaidThisMonth +
    leasePaidThisMonth +
    reminderPaidThisMonth;

  // ── DUES (upcoming) ───────────────────────────────────────────────
  const dues: Due[] = [];
  const expectedInflows: ExpectedInflow[] = [];
  for (const r of upcomingReminders) {
    // Vehicle-doc renewals (PUC / FC / RC / Road tax / Insurance copy)
    // are surfaced via the dedicated "Documents expiring soon" tile
    // with proper labels and a vehicle-deep-link. Skip them here to
    // avoid showing the same reminder twice on the dashboard.
    if (r.kind === "VEHICLE_DOC_RENEWAL") continue;
    // Prepaid recharge validity is an expiry tracker, not a payable due —
    // it surfaces on the Reminders page + notifications with proper copy
    // and a Recharge link. Skip here so it doesn't show a raw enum label
    // and dead-end at the generic confirm dialog (which rejects it).
    if (r.kind === "UTILITY_RECHARGE_DUE") continue;
    // "Bill expected" carries no amount and no bill to pay — it's a
    // prompt to go enter one. Showing it among Dues would put a ₹0 row
    // in the payables list and dead-end at the confirm dialog.
    if (r.kind === "UTILITY_BILL_EXPECTED") continue;
    const label =
      r.subscription?.name ??
      (r.utilityBill?.provider
        ? `${r.utilityBill.provider.providerName} bill`
        : null) ??
      r.investment?.name ??
      r.loan?.lenderContact?.name ??
      r.loan?.lender ??
      r.kind.replace(/_/g, " ");
    // Subscriptions / utility bills have dedicated pay flows — deep-link
    // straight to the relevant page so the dashboard doesn't dead-end
    // at the generic /reminders confirm dialog (which rejects them).
    const href = r.subscription?.id
      ? `/subscriptions/${r.subscription.id}`
      : r.utilityBill?.provider?.id
        ? `/bills/providers/${r.utilityBill.provider.id}`
        : "/reminders";
    const payHref = r.subscription?.id
      ? `/subscriptions/${r.subscription.id}`
      : r.utilityBill?.provider?.id
        ? `/bills/providers/${r.utilityBill.provider.id}`
        : `/reminders?confirm=${r.id}`;
    dues.push({
      id: `reminder:${r.id}`,
      source: "REMINDER",
      kind: r.kind,
      label,
      dueDate: r.dueDate.toISOString(),
      amount: r.amount == null ? null : Number(r.amount),
      href,
      payHref,
    });
  }
  // Per-loan paid this month — used to mark a due as paid once
  // cumulative payments cover the EMI (handles both the loan-pay
  // endpoint AND generic LOAN_PAYMENT transactions).
  const loanPaidByLoanId = new Map<string, number>();
  for (const t of loanPaymentsThisMonth) {
    if (!t.loanId) continue;
    loanPaidByLoanId.set(
      t.loanId,
      (loanPaidByLoanId.get(t.loanId) ?? 0) + Number(t.amount),
    );
  }
  for (const l of upcomingLoanDues) {
    if (!l.nextDueDate) continue;
    // Money you lent out is coming IN. It gets its own list — pushing it into
    // `dues` would inflate the payables total, nextMonthBreakdown.loans, and
    // the "paid against this month's dues" bar.
    if (l.direction === "LENT") {
      const est = interestExpectedSince({
        startedAt: l.startedAt,
        annualRate: l.interestRate == null ? null : Number(l.interestRate),
        outstanding: Number(l.outstanding),
        entries: l.ledgerEntries.map((e) => ({
          paidAt: e.paidAt,
          principalAmount: Number(e.principalAmount),
          interestAmount: Number(e.interestAmount),
          periodTo: e.periodTo,
        })),
        asOf: today,
      });
      expectedInflows.push({
        id: `loan-receipt:${l.id}`,
        source: "LOAN",
        kind: l.interestCadence === "AT_MATURITY" ? "AT MATURITY" : "INTEREST DUE",
        label: counterpartyName(l),
        dueDate: l.nextDueDate.toISOString(),
        amount: null,
        estimate: est?.expected ?? null,
        href: `/loans/${l.id}`,
        payHref: `/loans/${l.id}?settle=1`,
      });
      continue;
    }
    const emi = l.emiAmount == null ? null : Number(l.emiAmount);
    // Only credit a current-month LOAN_PAYMENT against an EMI when the
    // EMI's own due date is in the current month OR overdue. After
    // last month's EMI was paid, the loan's `nextDueDate` auto-rolls
    // forward into next month — without this gate the just-paid
    // current-month payment was being subtracted from the next-month
    // EMI, making the upcoming due look already-paid on the dashboard.
    // Overdue EMIs still show partial-payment progress correctly.
    const dueNotInFutureMonth = l.nextDueDate < nextMonthBegin;
    const paidThisMonth = dueNotInFutureMonth
      ? loanPaidByLoanId.get(l.id) ?? 0
      : 0;
    const outstanding =
      emi == null ? null : Math.max(0, emi - paidThisMonth);
    // Fully covered and the due date has passed: that instalment is history,
    // already listed under "Paid this month". Keeping it here put a ₹0 "Paid"
    // row in the Overdue group under a red "7d overdue" label. A settled
    // instalment whose date is still ahead keeps its row — the Paid tick is
    // what tells the user the coming debit is covered.
    if (emi != null && paidThisMonth >= emi && l.nextDueDate < today) continue;
    dues.push({
      id: `loan:${l.id}`,
      source: "LOAN",
      kind:
        l.source === "CARD_EMI"
          ? "CARD EMI"
          : l.repaymentMode === "AD_HOC"
            ? "INTEREST DUE"
            : "LOAN EMI",
      label: counterpartyName(l),
      dueDate: l.nextDueDate.toISOString(),
      amount: outstanding,
      ...(emi != null && paidThisMonth > 0
        ? { total: emi, paid: Math.min(emi, paidThisMonth) }
        : {}),
      href: `/loans/${l.id}`,
      payHref: `/loans/${l.id}?pay=1`,
    });
  }
  const cardAccountsWithStatement = new Set<string>();
  for (const s of upcomingCardBills) {
    const paid = sumCleared(s.payments);
    const total = Number(s.totalDue);
    const outstanding = Math.max(0, total - paid);
    if (outstanding === 0) continue;
    cardAccountsWithStatement.add(s.account.id);
    const cardId = s.account.linkedCard?.id ?? null;
    const cardHref = cardId ? `/cards/${cardId}` : "/cards";
    dues.push({
      id: `card-statement:${s.id}`,
      source: "CARD_STATEMENT",
      kind: "CARD BILL",
      label: s.account.name,
      dueDate: s.dueDate.toISOString(),
      amount: outstanding,
      ...(paid > 0 ? { total, paid: Math.min(total, paid) } : {}),
      href: cardHref,
      ...(cardId ? { payHref: `${cardHref}?pay=1` } : {}),
    });
  }
  // Manual-override + computed fallback for credit-card accounts that
  // have a billing cycle configured but no materialised CardStatement.
  for (const a of accounts) {
    if (a.kind !== "CARD") continue;
    if (cardAccountsWithStatement.has(a.id)) continue;
    const linkedCardId = a.linkedCard?.id ?? null;
    const cardBal = cardBalances.find((b) => b.accountId === a.id);
    const cardBalanceNow = cardBal?.balance ?? 0;
    const manualDue = a.nextBillDue;
    const manualAmount =
      a.nextBillAmount != null ? Number(a.nextBillAmount) : null;
    if (
      manualDue &&
      manualAmount != null &&
      manualAmount > 0 &&
      manualDue.getTime() <= windowEnd.getTime()
    ) {
      const paidUntagged = await untaggedPaymentsToCard(a.id, manualDue);
      const outstanding = Math.max(0, manualAmount - paidUntagged);
      if (outstanding > 0) {
        const cardHref = linkedCardId ? `/cards/${linkedCardId}` : "/cards";
        dues.push({
          id: `card-manual:${a.id}`,
          source: "CARD_STATEMENT",
          kind: "CARD BILL",
          label: a.name,
          dueDate: manualDue.toISOString(),
          amount: outstanding,
          ...(paidUntagged > 0
            ? { total: manualAmount, paid: Math.min(manualAmount, paidUntagged) }
            : {}),
          href: cardHref,
          ...(linkedCardId ? { payHref: `${cardHref}?pay=1` } : {}),
        });
      }
      continue;
    }
    if (a.statementDate == null || cardBalanceNow <= 0) continue;
    const sd = a.statementDate;
    const grace = a.gracePeriod ?? 0;
    const ty = today.getUTCFullYear();
    const tm = today.getUTCMonth();
    const td = today.getUTCDate();
    let closeY = ty;
    let closeM = tm;
    if (td < sd) {
      closeM -= 1;
      if (closeM < 0) {
        closeM = 11;
        closeY -= 1;
      }
    }
    const monthLastDay = new Date(
      Date.UTC(closeY, closeM + 1, 0),
    ).getUTCDate();
    const lastClose = new Date(
      Date.UTC(closeY, closeM, Math.min(sd, monthLastDay)),
    );
    const computedDue = new Date(lastClose.getTime() + grace * 86400000);
    if (computedDue.getTime() > windowEnd.getTime()) continue;
    // Match the card-balance "owed" definition: EXPENSE + INVESTMENT BUY.
    // Without INVESTMENT here, a gold/jewel buy posted after the close
    // sits in `cardBalanceNow` but isn't subtracted out, inflating the
    // just-closed bill by the open-cycle's investment spend.
    const chargesAfterClose = await prisma.transaction.aggregate({
      where: {
        accountId: a.id,
        date: { gt: lastClose },
        OR: [
          { type: "EXPENSE", transferId: null },
          { type: "INVESTMENT", investmentAction: "BUY", transferId: null },
        ],
      },
      _sum: { amount: true },
    });
    const computedAmount = Math.max(
      0,
      cardBalanceNow - Number(chargesAfterClose._sum.amount ?? 0),
    );
    if (computedAmount <= 0) continue;
    const cardHref = linkedCardId ? `/cards/${linkedCardId}` : "/cards";
    dues.push({
      id: `card-computed:${a.id}`,
      source: "CARD_STATEMENT",
      kind: "CARD BILL",
      label: a.name,
      dueDate: computedDue.toISOString(),
      amount: computedAmount,
      href: cardHref,
      ...(linkedCardId ? { payHref: `${cardHref}?pay=1` } : {}),
    });
  }
  for (const s of upcomingLeaseDues) {
    const counterparty =
      s.lease.direction === "LEASED_OUT"
        ? (s.lease.lesseeContact?.name ?? s.lease.lesseeName)
        : (s.lease.lessorContact?.name ?? s.lease.lessorName);
    dues.push({
      id: `lease:${s.id}`,
      source: "LEASE",
      kind: s.lease.direction === "LEASED_OUT" ? "LEASE INCOME" : "LEASE PAYMENT",
      label: counterparty ?? "Lease",
      dueDate: s.dueDate.toISOString(),
      amount: Number(s.amount),
      href: `/leases/${s.lease.id}`,
      payHref: `/leases/${s.lease.id}?confirm=${s.id}`,
    });
  }
  dues.sort((a, b) => a.dueDate.localeCompare(b.dueDate));

  // Suppress next-month items unless we're in the last week of the
  // current calendar month.
  const visibleDues = isNearMonthEnd
    ? dues
    : dues.filter(
        (d) => new Date(d.dueDate).getTime() < nextMonthBegin.getTime(),
      );

  // ── SETTLED ───────────────────────────────────────────────────────
  const settled: SettledItem[] = [];
  for (const s of cardStatementsTouchedThisMonth) {
    const paymentsThisMonth = s.payments.filter(
      (p) => p.date >= monthStart && p.date < nextMonthBegin,
    );
    const paidAmount = sumCleared(paymentsThisMonth);
    if (paidAmount === 0) continue;
    const latestPaymentDate = paymentsThisMonth.reduce(
      (latest: Date, p) => (p.date > latest ? p.date : latest),
      paymentsThisMonth[0]?.date ?? monthStart,
    );
    const cardId = s.account.linkedCard?.id ?? null;
    const isFullyClosed =
      s.paidAt && s.paidAt >= monthStart && s.paidAt < nextMonthBegin;
    settled.push({
      id: `card-statement:${s.id}`,
      source: "CARD_STATEMENT",
      kind: isFullyClosed ? "CARD BILL" : "CARD BILL · partial",
      label: s.account.name,
      amount: paidAmount,
      paidAt: latestPaymentDate.toISOString(),
      href: cardId ? `/cards/${cardId}` : "/cards",
    });
  }
  for (const t of untaggedCardPaymentsThisMonth) {
    const cardId = t.toAccount?.linkedCard?.id ?? null;
    settled.push({
      id: `card-untagged:${t.id}`,
      source: "CARD_STATEMENT",
      kind: "CARD PAYMENT",
      label: t.toAccount?.name ?? "Card",
      amount: paymentCleared(t),
      paidAt: t.date.toISOString(),
      href: cardId ? `/cards/${cardId}` : "/cards",
    });
  }
  for (const t of loanPaymentsThisMonth) {
    const label = t.loan ? counterpartyName(t.loan) : "Loan payment";
    settled.push({
      id: `loan-payment:${t.id}`,
      source: "LOAN",
      kind:
        t.loan?.source === "CARD_EMI"
          ? "CARD EMI"
          : t.loan?.repaymentMode === "AD_HOC"
            ? "HAND LOAN"
            : "LOAN EMI",
      label,
      amount: Number(t.amount),
      paidAt: t.date.toISOString(),
      href: t.loanId ? `/loans/${t.loanId}` : "/loans/bank",
    });
  }
  // Receipts on money lent out. Listed as activity so the month reads
  // completely, but they never touch the payables figures above.
  for (const t of loanReceiptsThisMonth) {
    settled.push({
      id: `loan-receipt:${t.id}`,
      source: "LOAN",
      kind: "LOAN RECEIPT",
      label: t.loan ? counterpartyName(t.loan) : "Loan receipt",
      amount: Number(t.amount),
      paidAt: t.date.toISOString(),
      href: t.loanId ? `/loans/${t.loanId}` : "/loans/hand/lent",
    });
  }
  for (const t of leasePaymentsThisMonth) {
    const lease = t.leaseSchedule?.lease;
    const counterparty =
      lease?.direction === "LEASED_OUT"
        ? (lease.lesseeContact?.name ?? lease.lesseeName)
        : (lease?.lessorContact?.name ?? lease?.lessorName);
    settled.push({
      id: `lease-payment:${t.id}`,
      source: "LEASE",
      kind:
        lease?.direction === "LEASED_OUT" ? "LEASE INCOME" : "LEASE PAYMENT",
      label: counterparty ?? "Lease",
      amount: Number(t.amount),
      paidAt: t.date.toISOString(),
      href: lease ? `/leases/${lease.id}` : "/leases",
    });
  }
  for (const r of confirmedRemindersThisMonth) {
    if (r.amount == null) continue;
    const label =
      r.investment?.name ??
      r.loan?.lenderContact?.name ??
      r.loan?.lender ??
      "Reminder";
    settled.push({
      id: `reminder:${r.id}`,
      source: "REMINDER",
      kind: "REMINDER",
      label,
      amount: Number(r.amount),
      paidAt:
        r.confirmedTransaction?.date.toISOString() ?? monthStart.toISOString(),
      href: "/reminders",
    });
  }
  settled.sort((a, b) => b.paidAt.localeCompare(a.paidAt));

  // ── MONTHLY TOTALS ────────────────────────────────────────────────
  // Run the totals over the FULL `dues` list (not `visibleDues`) so the
  // "Due Next Month" tile always reports a real figure regardless of the
  // current-month display filter.
  const nextMonthStart = nextMonthBegin.getTime();
  const nextMonthEnd = new Date(
    nextMonthBegin.getFullYear(),
    nextMonthBegin.getMonth() + 1,
    1,
  ).getTime();
  let currentMonthDueRemaining = 0;
  let currentMonthNonCardDueRemaining = 0;
  let currentMonthInsuranceDue = 0;
  let nextMonthDue = 0;
  const nextMonthBreakdown = { cards: 0, insurance: 0, loans: 0, leases: 0 };
  for (const d of dues) {
    if (d.amount == null) continue;
    const t = new Date(d.dueDate).getTime();
    const isInsurance = d.source === "REMINDER" && d.kind === "INSURANCE_PREMIUM";
    if (t < nextMonthStart) {
      currentMonthDueRemaining += d.amount;
      if (d.source !== "CARD_STATEMENT") currentMonthNonCardDueRemaining += d.amount;
      if (isInsurance) currentMonthInsuranceDue += d.amount;
    } else if (t < nextMonthEnd) {
      // Cards are added to the next-month tile from the full unpaid
      // balance below — skip them here so they're not double-counted.
      if (d.source === "CARD_STATEMENT") continue;
      nextMonthDue += d.amount;
      if (isInsurance) nextMonthBreakdown.insurance += d.amount;
      else if (d.source === "LOAN" || d.kind === "LOAN_EMI")
        nextMonthBreakdown.loans += d.amount;
      else if (d.source === "LEASE") nextMonthBreakdown.leases += d.amount;
    }
  }
  // Card outstanding for the next-month tile = the live card-account
  // balance (opening + expense − income + transfersOut − transfersIn).
  // This includes the OPEN cycle's spend (e.g. a gold-on-card buy
  // posted today) and works for cards that have never had a statement
  // materialised yet. `unpaidTotalForCardAccount` only sees closed
  // cycles and would miss both cases.
  let cardsOutstanding = 0;
  for (const cb of cardBalances) {
    cardsOutstanding += Math.max(0, cb.balance);
  }
  nextMonthDue += cardsOutstanding;
  nextMonthBreakdown.cards = cardsOutstanding;
  const currentMonthDueGross = currentMonthDuePaid + currentMonthDueRemaining;

  expectedInflows.sort((a, b) => a.dueDate.localeCompare(b.dueDate));

  return {
    dues: visibleDues,
    expectedInflows,
    settled,
    currentMonthDueGross,
    currentMonthDuePaid,
    currentMonthDueRemaining,
    currentMonthNonCardDueRemaining,
    currentMonthInsuranceDue,
    nextMonthDue,
    nextMonthBreakdown,
  };
}

/**
 * Vehicle documents (RC / FC / PUC / Road Tax / Insurance copy / Other)
 * whose expiry falls within the next `windowDays` (or already passed).
 * Powers the "Documents expiring soon" tile on the dashboard. Cheap —
 * one indexed lookup; small result set in practice.
 */
export async function getExpiringVehicleDocuments(args: {
  workspaceId: string;
  today: Date;
  windowDays?: number;
}): Promise<ExpiringDocument[]> {
  const window = args.windowDays ?? 30;
  const horizon = new Date(args.today);
  horizon.setUTCDate(horizon.getUTCDate() + window);

  const docs = await prisma.vehicleDocument.findMany({
    where: {
      workspaceId: args.workspaceId,
      expiryAt: { lte: horizon },
    },
    orderBy: { expiryAt: "asc" },
    take: 50,
    include: {
      vehicle: { select: { id: true, name: true, registrationNo: true } },
    },
  });

  return docs.map((d) => {
    const expiry = d.expiryAt as Date;
    const days = Math.round(
      (expiry.getTime() - args.today.getTime()) / 86_400_000,
    );
    return {
      id: d.id,
      kind: d.kind,
      label: d.label,
      expiryAt: expiry.toISOString(),
      daysLeft: days,
      vehicle: {
        id: d.vehicle.id,
        name: d.vehicle.name,
        registrationNo: d.vehicle.registrationNo,
      },
    };
  });
}

/**
 * Life-family insurance policies (LIFE / TERM / ULIP / ENDOWMENT)
 * whose maturityAt falls within the next `windowDays`. For long-term
 * planning the default window is wider than vehicle docs — 90 days —
 * but the caller can override.
 *
 * VEHICLE / HEALTH policies are intentionally excluded: their cycle is
 * captured by the existing INSURANCE_PREMIUM reminders + Upcoming Dues
 * tile (annual renewal = next premium due). Maturity only has a
 * separate meaning for long-tenure life-family products.
 */
export async function getMaturingPolicies(args: {
  workspaceId: string;
  today: Date;
  windowDays?: number;
}): Promise<MaturingPolicy[]> {
  const window = args.windowDays ?? 90;
  const horizon = new Date(args.today);
  horizon.setUTCDate(horizon.getUTCDate() + window);

  const policies = await prisma.investment.findMany({
    where: {
      workspaceId: args.workspaceId,
      kind: "INSURANCE",
      active: true,
      maturityAt: { not: null, lte: horizon },
      policyType: { in: ["LIFE", "TERM", "ULIP", "ENDOWMENT"] },
    },
    orderBy: { maturityAt: "asc" },
    take: 30,
    select: {
      id: true,
      name: true,
      policyType: true,
      institution: true,
      policyNumber: true,
      maturityAt: true,
      maturityValue: true,
      sumAssured: true,
    },
  });

  return policies.map((p) => {
    const maturity = p.maturityAt as Date;
    const days = Math.round(
      (maturity.getTime() - args.today.getTime()) / 86_400_000,
    );
    return {
      id: p.id,
      name: p.name,
      policyType: p.policyType,
      institution: p.institution,
      policyNumber: p.policyNumber,
      maturityAt: maturity.toISOString(),
      daysLeft: days,
      maturityValue: p.maturityValue == null ? null : Number(p.maturityValue),
      sumAssured: p.sumAssured == null ? null : Number(p.sumAssured),
    };
  });
}
