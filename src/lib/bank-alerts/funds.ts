/**
 * Money on the accounts and cards an alert can be recorded against: the
 * same balances and available limits the app's own pickers show
 * (GET /api/accounts, GET /api/cards), so the alert form's dropdowns read
 * the same — and refuse the same amounts.
 */
import { prisma } from "@/lib/prisma";
import { visibilityFilter, type canAccessRecord } from "@/lib/permissions";
import { computeAccountBalance } from "@/lib/account-balance";
import { computeAccountAvailableLimit } from "@/lib/card-available-limit";
import { currentCardBill } from "@/lib/card-statement-service";
import { isForeignWallet } from "@/lib/brokerage";
import {
  normalizeFundingSourceOrder,
  type FundingAccount,
  type FundingCard,
  type FundingSourceKind,
} from "@/lib/funding-sources";
import { formatINR } from "@/lib/utils";

/**
 * `fn` over `items`, at most `limit` at a time. Each balance is five
 * queries; firing them for every account at once exhausts small
 * connection pools (and `prisma dev` closes connections outright).
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

type Actor = {
  workspaceId: string;
  ownOnly: boolean;
  session: Parameters<typeof canAccessRecord>[0];
};

/**
 * The ledger account a card's money moves through. A credit card has its own
 * companion account. A debit card the Cards page created has none — it only
 * names the bank account it draws on — so its spends go to that account.
 */
export function cardPostingAccount(card: {
  kind: string;
  accountId: string | null;
  parentAccountId: string | null;
}): string | null {
  return card.accountId ?? (card.kind === "DEBIT" ? card.parentAccountId : null);
}

export const UNLINKED_DEBIT_CARD =
  "isn't linked to a bank account in Kalanjiyam — pick the bank account it draws on, or link the card on the Cards page.";

export type FundingView = {
  /** Bank, cash, wallet and rupee brokerage accounts, with their balance. */
  accounts: FundingAccount[];
  /**
   * Cards that can take a posting. `accountId` is the account the money
   * moves through; `availableLimit` is what's left to spend — a credit
   * card's limit, a debit card's bank balance.
   */
  cards: FundingCard[];
  /** The workspace's picker group order. */
  order: FundingSourceKind[];
  /** Credit cards: what's owed on them now, for the card-bill picker. */
  cardDue: Record<string, number>;
};

const owner = {
  ownerUser: { select: { id: true, name: true } },
  ownerContact: { select: { id: true, name: true } },
} as const;

/** Everything the alert form's account pickers need, with live balances. */
export async function fundingView(actor: Actor): Promise<FundingView> {
  const visible = visibilityFilter(actor.session, actor.ownOnly);
  const [accounts, cards, ws] = await Promise.all([
    prisma.account.findMany({
      where: {
        workspaceId: actor.workspaceId,
        active: true,
        kind: { in: ["BANK", "WALLET", "CASH", "BROKERAGE"] },
        ...visible,
      },
      select: { id: true, name: true, kind: true, currency: true, ...owner },
      orderBy: { name: "asc" },
    }),
    prisma.card.findMany({
      where: { workspaceId: actor.workspaceId, active: true, ...visible },
      select: { id: true, name: true, kind: true, last4: true, accountId: true, parentAccountId: true, ...owner },
      orderBy: { name: "asc" },
    }),
    prisma.workspace.findUnique({ where: { id: actor.workspaceId }, select: { fundingSourceOrder: true } }),
  ]);
  // A foreign-currency wallet needs its own-currency figure for any
  // transfer, which this form doesn't ask for.
  const rupee = accounts.filter((a) => !isForeignWallet(a));
  const balanceOf = new Map<string, number>();
  const ids = [...new Set([...rupee.map((a) => a.id), ...cards.map((c) => cardPostingAccount(c)).filter((x): x is string => !!x)])];
  await mapLimit(ids, 4, async (id) => balanceOf.set(id, (await computeAccountBalance(id)).balance));
  const limits = new Map<string, number | null>();
  await mapLimit(
    cards.filter((c) => c.kind === "CREDIT" && c.accountId),
    4,
    async (c) => limits.set(c.id, await computeAccountAvailableLimit(c.accountId!)),
  );

  const cardDue: Record<string, number> = {};
  const outCards: FundingCard[] = [];
  for (const c of cards) {
    const post = cardPostingAccount(c);
    if (c.kind === "CREDIT" && c.accountId) cardDue[c.id] = Math.max(0, balanceOf.get(c.accountId) ?? 0);
    outCards.push({
      id: c.id,
      name: c.name,
      kind: c.kind,
      last4: c.last4,
      accountId: post,
      availableLimit: c.kind === "CREDIT" ? (limits.get(c.id) ?? null) : post ? (balanceOf.get(post) ?? null) : null,
      ownerUser: c.ownerUser,
      ownerContact: c.ownerContact,
    });
  }
  return {
    accounts: rupee.map((a) => ({
      id: a.id,
      name: a.name,
      kind: a.kind as FundingAccount["kind"],
      balance: balanceOf.get(a.id) ?? 0,
      ownerUser: a.ownerUser,
      ownerContact: a.ownerContact,
    })),
    cards: outCards,
    order: normalizeFundingSourceOrder(ws?.fundingSourceOrder),
    cardDue,
  };
}

/**
 * Why `accountId` can't pay `amount` out, or null when it can: a bank, cash
 * or wallet account by its balance, a credit card's account by what's left
 * of its limit (no limit set → nothing to check). Brokerage wallets are
 * checked by createTransfer itself.
 */
/** A credit card's current bill, as the card-bill form shows it. */
export type FormCardBill = { due: number; total: number | null; dueDate: string | null };

/**
 * The bill each credit card in the form is being paid against — what the
 * card's page shows as amount due — keyed by card id. A card with no bill
 * (no statement yet and no statement day) is left out.
 */
export async function creditCardBills(funding: FundingView): Promise<Record<string, FormCardBill>> {
  const credit = funding.cards.filter((c) => c.kind === "CREDIT" && c.accountId);
  if (credit.length === 0) return {};
  const accounts = await prisma.account.findMany({
    where: { id: { in: credit.map((c) => c.accountId!) } },
    select: { id: true, statementDate: true, gracePeriod: true, nextBillDue: true, nextBillAmount: true },
  });
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const out: Record<string, FormCardBill> = {};
  await mapLimit(credit, 4, async (c) => {
    const acc = byId.get(c.accountId!);
    if (!acc) return;
    const bill = await currentCardBill(acc, funding.cardDue[c.id]);
    if (bill) {
      out[c.id] = {
        due: Math.round(bill.due * 100) / 100,
        total: bill.total,
        dueDate: bill.dueDate ? bill.dueDate.toISOString().slice(0, 10) : null,
      };
    }
  });
  return out;
}

export async function shortfall(accountId: string, amount: number): Promise<string | null> {
  const account = await prisma.account.findUnique({
    where: { id: accountId },
    select: { name: true, kind: true, linkedCard: { select: { name: true, last4: true } } },
  });
  if (!account || account.kind === "BROKERAGE") return null;
  if (account.kind === "CARD") {
    const avail = await computeAccountAvailableLimit(accountId);
    if (avail == null || amount <= avail + 0.005) return null;
    const card = account.linkedCard;
    const name = card ? `${card.name}${card.last4 ? ` ••${card.last4}` : ""}` : account.name;
    return `${name} has ${formatINR(Math.max(0, avail))} of its limit left — not enough for ${formatINR(amount)}.`;
  }
  const { balance } = await computeAccountBalance(accountId);
  if (amount <= balance + 0.005) return null;
  return `${account.name} has ${formatINR(balance)} — not enough for ${formatINR(amount)}. Record the money that came into it first, or pick another account.`;
}

export type ContactBalance = { owesMe: number; iOwe: number };

/** What each contact owes the user, and the user them, from open charges. */
export async function contactBalances(workspaceId: string): Promise<Map<string, ContactBalance>> {
  const rows = await prisma.memberCharge.groupBy({
    by: ["beneficiaryContactId", "direction"],
    where: { workspaceId, status: { in: ["OUTSTANDING", "PARTIAL"] } },
    _sum: { amount: true, settledAmount: true },
  });
  const out = new Map<string, ContactBalance>();
  for (const r of rows) {
    const left = Math.round((Number(r._sum.amount ?? 0) - Number(r._sum.settledAmount ?? 0)) * 100) / 100;
    if (left <= 0.005) continue;
    const b = out.get(r.beneficiaryContactId) ?? { owesMe: 0, iOwe: 0 };
    if (r.direction === "USER_OWES") b.iOwe += left;
    else b.owesMe += left;
    out.set(r.beneficiaryContactId, b);
  }
  return out;
}
