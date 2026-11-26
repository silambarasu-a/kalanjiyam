/**
 * Read side of the bank-alerts page: the list with its tabs, counts and
 * suggestions, and one alert's detail. Writes live in ./service.
 */
import { prisma } from "@/lib/prisma";
import { BankAlertStatus, type Prisma } from "@/generated/prisma/client";
import { findPairs, hintFromPayee, type HintKind } from "./insights";
import { categoryLabel } from "./match";
import { SKIP_REASONS, type SkipReason } from "./labels";
import {
  findCandidates,
  hintContext,
  inr,
  sourceLabelOf,
  toInsight,
  type Actor,
  type Candidate,
  type Conn,
} from "./service";

export const TABS = {
  needs: [BankAlertStatus.PENDING, BankAlertStatus.DUPLICATE, BankAlertStatus.UNPARSED],
  recorded: [BankAlertStatus.RECORDED],
  already: [BankAlertStatus.ALREADY_RECORDED],
  skipped: [BankAlertStatus.SKIPPED],
  ignored: [BankAlertStatus.IGNORED],
  all: null,
} as const;

export type Tab = keyof typeof TABS;

const SUB = {
  new: BankAlertStatus.PENDING,
  match: BankAlertStatus.DUPLICATE,
  unread: BankAlertStatus.UNPARSED,
} as const;

export type ListQuery = {
  tab: Tab;
  /** Inside "needs": one kind of open alert. */
  sub?: keyof typeof SUB;
  dir?: "in" | "out";
  bank?: string;
  q?: string;
  from?: string;
  to?: string;
  offset?: number;
  limit?: number;
};

/** What the row's main button does. */
export type Primary =
  | "record"
  | "record-transfer"
  | "record-card"
  | "skip-both"
  | "already"
  | "confirm"
  | "view"
  | "open"
  | "move-back"
  | "unignore";

export type AlertRow = {
  id: string;
  status: BankAlertStatus;
  direction: "DEBIT" | "CREDIT" | null;
  amount: number | null;
  title: string;
  sourceLabel: string;
  target: string | null;
  channel: string | null;
  receivedAt: string;
  /** YYYY-MM-DD, the day the money moved. */
  day: string;
  note: string | null;
  skipReason: string | null;
  linked: { id: string; description: string; what: string } | null;
  /** Recorded, then the transaction was deleted in the app. */
  deleted: boolean;
  chip: { text: string; tone: "kind" | "plain" | "match" | "warn" } | null;
  pairText: string | null;
  pairId: string | null;
  primary: Primary;
};

const rowInclude = {
  account: { select: { name: true } },
  card: { select: { name: true } },
  transaction: {
    select: {
      id: true,
      description: true,
      type: true,
      category: { select: { name: true, parent: { select: { name: true } } } },
    },
  },
} satisfies Prisma.BankAlertInclude;

type Row = Prisma.BankAlertGetPayload<{ include: typeof rowInclude }>;

function ymd(d: Date): string {
  // The IST calendar day, as the rest of the app shows dates.
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

function timeLabel(d: Date): string {
  return d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
}

const HINT_CHIP: Record<HintKind, { debit: string; credit: string; primary: Primary }> = {
  transfer: { debit: "Transfer to your own account", credit: "Transfer from your own account", primary: "record-transfer" },
  card: { debit: "Card bill payment", credit: "Card bill payment", primary: "record-card" },
  broker: { debit: "Broker wallet top-up", credit: "Withdrawal from your broker", primary: "record-transfer" },
  wallet: { debit: "Wallet top-up", credit: "From your wallet", primary: "record-transfer" },
  invest: { debit: "SIP or investment — record it on Investments, then mark as already recorded", credit: "Investment", primary: "already" },
  loan: { debit: "Loan EMI — record it on Loans, then mark as already recorded", credit: "Loan", primary: "already" },
  bill: { debit: "Bill or recharge", credit: "Bill or recharge", primary: "record" },
};

function whatOf(t: NonNullable<Row["transaction"]>): string {
  if (t.category) return categoryLabel({ id: "", name: t.category.name, parentName: t.category.parent?.name ?? null });
  if (t.type === "TRANSFER") return "Transfer";
  if (t.type === "INVESTMENT") return "Investment";
  return t.type === "INCOME" ? "Income" : "No category";
}

function where(conn: Conn, q: ListQuery): Prisma.BankAlertWhereInput {
  const statuses = TABS[q.tab];
  const w: Prisma.BankAlertWhereInput = { connectionId: conn.id };
  if (statuses) w.status = q.tab === "needs" && q.sub ? SUB[q.sub] : { in: [...statuses] };
  if (q.dir) w.direction = q.dir === "in" ? "CREDIT" : "DEBIT";
  if (q.bank) w.bank = q.bank;
  if (q.from || q.to) {
    w.receivedAt = {
      ...(q.from ? { gte: new Date(`${q.from}T00:00:00+05:30`) } : {}),
      ...(q.to ? { lte: new Date(`${q.to}T23:59:59.999+05:30`) } : {}),
    };
  }
  const s = q.q?.trim();
  if (s) {
    const n = Number(s.replace(/[₹,\s]/g, ""));
    w.OR = [
      { counterparty: { contains: s, mode: "insensitive" } },
      { subject: { contains: s, mode: "insensitive" } },
      { reference: { contains: s } },
      ...(Number.isFinite(n) && n > 0 ? [{ amount: n }] : []),
    ];
  }
  return w;
}

export async function listAlerts(conn: Conn & { lastIngestAt: Date | null }, actor: Actor, q: ListQuery) {
  const limit = Math.min(Math.max(q.limit ?? 100, 1), 200);
  const offset = Math.max(q.offset ?? 0, 0);
  const w = where(conn, q);
  const open = [BankAlertStatus.PENDING, BankAlertStatus.DUPLICATE];

  const [rows, total, counts, needs, openRows, ctx, banks] = await Promise.all([
    prisma.bankAlert.findMany({ where: w, include: rowInclude, orderBy: { receivedAt: "desc" }, skip: offset, take: limit }),
    prisma.bankAlert.count({ where: w }),
    prisma.bankAlert.groupBy({ by: ["status"], where: { connectionId: conn.id }, _count: true }),
    prisma.bankAlert.groupBy({
      by: ["direction"],
      where: { connectionId: conn.id, status: { in: [...TABS.needs] } },
      _sum: { amount: true },
      _count: true,
      _min: { receivedAt: true },
    }),
    // Pairs are found among every open alert, not just this page of them.
    prisma.bankAlert.findMany({
      where: { connectionId: conn.id, status: { in: open } },
      select: {
        id: true,
        direction: true,
        amount: true,
        accountId: true,
        cardId: true,
        counterparty: true,
        receivedAt: true,
        account: { select: { name: true } },
        bank: true,
        instrument: true,
        last4: true,
        sender: true,
      },
      orderBy: { receivedAt: "desc" },
      take: 500,
    }),
    hintContext(actor),
    prisma.bankAlert.findMany({
      where: { connectionId: conn.id, bank: { not: null } },
      distinct: ["bank"],
      select: { bank: true },
    }),
  ]);

  const pairs = findPairs(openRows.map(toInsight));
  const byId = new Map(openRows.map((r) => [r.id, r]));

  const out: AlertRow[] = rows.map((a) => {
    const amount = a.amount == null ? null : Number(a.amount);
    const isOpen = a.status === BankAlertStatus.PENDING || a.status === BankAlertStatus.DUPLICATE;
    let chip: AlertRow["chip"] = null;
    let pairText: string | null = null;
    let pairId: string | null = null;
    let primary: Primary = "record";

    if (a.status === BankAlertStatus.UNPARSED) {
      chip = { text: a.note ?? "No reading rule for this format yet", tone: "warn" };
      primary = "view";
    } else if (a.status === BankAlertStatus.DUPLICATE) {
      chip = { text: a.note ?? "Looks already recorded", tone: "match" };
      primary = "confirm";
    }
    if (isOpen) {
      const p = pairs.get(a.id);
      const other = p ? byId.get(p.pairId) : undefined;
      if (p && other) {
        pairId = other.id;
        const otherAmt = inr(Number(other.amount));
        if (p.kind === "transfer") {
          chip = { text: "Transfer between your accounts", tone: "kind" };
          pairText =
            other.direction === "CREDIT"
              ? `Pairs with +${otherAmt} into ${other.account?.name ?? sourceLabelOf(other)}`
              : `Pairs with −${otherAmt} from ${other.account?.name ?? sourceLabelOf(other)}`;
          primary = "record-transfer";
        } else {
          chip = {
            text:
              a.direction === "DEBIT"
                ? `Failed and reversed — ${otherAmt} came back at ${timeLabel(other.receivedAt)}`
                : `Reverses the −${otherAmt} at ${timeLabel(other.receivedAt)}`,
            tone: "warn",
          };
          primary = "skip-both";
        }
      } else if (a.status === BankAlertStatus.PENDING) {
        const hint = hintFromPayee(a, ctx);
        if (hint && !(hint === "card" && a.cardId)) {
          const h = HINT_CHIP[hint];
          chip = { text: a.direction === "CREDIT" ? h.credit : h.debit, tone: hint === "bill" ? "plain" : "kind" };
          primary = h.primary;
        }
      }
    } else if (a.status === BankAlertStatus.RECORDED) {
      primary = a.transactionId ? "open" : "move-back";
    } else if (a.status === BankAlertStatus.ALREADY_RECORDED) {
      primary = a.transactionId ? "open" : "move-back";
    } else if (a.status === BankAlertStatus.SKIPPED) {
      primary = "move-back";
    } else if (a.status === BankAlertStatus.IGNORED) {
      chip = a.note ? { text: a.note, tone: "plain" } : null;
      primary = "unignore";
    }

    return {
      id: a.id,
      status: a.status,
      direction: a.direction,
      amount,
      title: a.counterparty ?? a.subject,
      sourceLabel: sourceLabelOf(a),
      target: a.card?.name ?? a.account?.name ?? null,
      channel: a.channel,
      receivedAt: a.receivedAt.toISOString(),
      day: ymd(a.occurredOn ?? a.receivedAt),
      note: a.note,
      skipReason: a.skipReason && a.skipReason in SKIP_REASONS ? SKIP_REASONS[a.skipReason as SkipReason] : null,
      linked: a.transaction ? { id: a.transaction.id, description: a.transaction.description, what: whatOf(a.transaction) } : null,
      deleted: a.status === BankAlertStatus.RECORDED && !a.transactionId,
      chip,
      pairText,
      pairId,
      primary,
    };
  });

  const count = (s: BankAlertStatus) => counts.find((c) => c.status === s)?._count ?? 0;
  const out$ = needs.find((n) => n.direction === "DEBIT");
  const in$ = needs.find((n) => n.direction === "CREDIT");
  const oldest = needs.map((n) => n._min.receivedAt).filter((d): d is Date => !!d).sort((x, y) => +x - +y)[0];

  return {
    rows: out,
    total,
    offset,
    limit,
    counts: {
      needs: TABS.needs.reduce((s, st) => s + count(st), 0),
      new: count(BankAlertStatus.PENDING),
      match: count(BankAlertStatus.DUPLICATE),
      unread: count(BankAlertStatus.UNPARSED),
      recorded: count(BankAlertStatus.RECORDED),
      already: count(BankAlertStatus.ALREADY_RECORDED),
      skipped: count(BankAlertStatus.SKIPPED),
      ignored: count(BankAlertStatus.IGNORED),
      all: counts.reduce((s, c) => s + c._count, 0),
    },
    summary: {
      out: Number(out$?._sum.amount ?? 0),
      in: Number(in$?._sum.amount ?? 0),
      oldest: oldest?.toISOString() ?? null,
      pairs: Math.floor([...pairs.values()].length / 2),
    },
    banks: banks.map((b) => b.bank!).sort(),
    health: {
      lastIngestAt: conn.lastIngestAt?.toISOString() ?? null,
      /** Nothing from the Mac agent for a day: alerts may be missing. */
      stale: !!conn.lastIngestAt && Date.now() - conn.lastIngestAt.getTime() > 86_400_000,
      telegramLinked: !!conn.telegramChatId,
    },
  };
}

export async function alertDetail(conn: Conn, actor: Actor, id: string) {
  const a = await prisma.bankAlert.findUnique({ where: { id }, include: rowInclude });
  if (!a || a.connectionId !== conn.id) return null;
  const open = a.status === BankAlertStatus.PENDING || a.status === BankAlertStatus.DUPLICATE || a.status === BankAlertStatus.UNPARSED;
  const candidates: Candidate[] = open ? await findCandidates(actor, a) : [];
  return {
    id: a.id,
    status: a.status,
    direction: a.direction,
    amount: a.amount == null ? null : Number(a.amount),
    title: a.counterparty ?? a.subject,
    counterparty: a.counterparty,
    subject: a.subject,
    sender: a.sender,
    sourceLabel: sourceLabelOf(a),
    target: a.card?.name ?? a.account?.name ?? null,
    channel: a.channel,
    reference: a.reference,
    excerpt: a.excerpt,
    note: a.note,
    receivedAt: a.receivedAt.toISOString(),
    day: ymd(a.occurredOn ?? a.receivedAt),
    resolvedAt: a.resolvedAt?.toISOString() ?? null,
    skipReason: a.skipReason && a.skipReason in SKIP_REASONS ? SKIP_REASONS[a.skipReason as SkipReason] : null,
    telegramSent: a.telegramMessageId != null,
    telegramLinked: !!conn.telegramChatId,
    linked: a.transaction ? { id: a.transaction.id, description: a.transaction.description, what: whatOf(a.transaction) } : null,
    deleted: a.status === BankAlertStatus.RECORDED && !a.transactionId,
    candidates,
  };
}
