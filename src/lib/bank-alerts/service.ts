/**
 * Bank alerts: mail agent → BankAlert → Telegram → Transaction.
 *
 * 1. The Mac mail agent posts raw alert emails to /api/bank-alerts/ingest
 *    with a per-connection bearer token. `ingestAlerts` parses each one,
 *    resolves which account or card it is, flags ones the books already hold,
 *    stores a BankAlert and sends it to the linked Telegram chat.
 * 2. The user replies "title | description | members" (or taps a button).
 *    `handleTelegramUpdate` records the transaction, as that user, with the
 *    same permission and ownership rules POST /api/transactions applies.
 *
 * Nothing is recorded without a reply: an unanswered alert stays PENDING.
 */
import { createHash, randomBytes } from "node:crypto";
import { prisma } from "@/lib/prisma";
import {
  type BankAlertDirection,
  BankAlertStatus,
  MemberChargeDirection,
  MemberChargeStatus,
  MemberChargeType,
  Prisma,
  ReminderKind,
} from "@/generated/prisma/client";
import {
  canAccessRecord,
  canModifyRecord,
  checkRoutePermission,
  mergeWithDefaults,
  visibilityFilter,
} from "@/lib/permissions";
import { resolveFarmParentCategoryIds } from "@/lib/farm-categories";
import { checkTransactionEditAllowed } from "@/lib/transaction-edit-lock";
import {
  describeSource,
  istDate,
  parseAlert,
  senderLabel,
  sourceKeyOf,
  type BankCode,
  type Instrument,
  type ParsedTransaction,
} from "./parse";
import { allocateShares, parseReply, REPLY_HELP, type ReplyMember } from "./reply";
import {
  categoryFromPayee,
  categoryLabel,
  contactFromPayee,
  matchCategory,
  matchContact,
  norm,
  type CategoryRow,
} from "./match";
import { cardPostingAccount, contactBalances, creditCardBills, fundingView, mapLimit, shortfall, UNLINKED_DEBIT_CARD } from "./funds";
import { fundFit, parseInvestEmail, pickHolding, type FundAllotment, type ParsedInvest } from "./parse-invest";
import { recordInvestmentBuy } from "@/lib/investment-buy";
import { loadAmfiSchemes } from "@/lib/amfi";
import { assertWalletCanPay, loadBrokerageForHolding } from "@/lib/brokerage-wallet";
import { findPairs, hintFromPayee, nameWords, walletPhrase, type HintKind, type InsightAlert, type Pair } from "./insights";
import { SKIP_REASONS, type SkipReason } from "./labels";
import { billFormView } from "./bills";
import { UtilityPayError, writeBillPayment, writeRecharge } from "@/lib/utility-payments";
import { computeDueDate, computeRechargeExpiry, derivedBillPeriod, formatBillDate } from "@/lib/bill-schedule";
import { resolveUtilityCategoryId } from "@/lib/utility-category";
import { anchorCursorToBill } from "@/lib/utility-cycle";
import { ADVANCE_NONNEG_MESSAGE, isAdvanceNonNegViolation } from "@/lib/utility-advance-guard";
import * as tg from "./telegram";
import { transferCreateSchema } from "@/lib/validators-domain";
import { createTransfer, TransferError } from "@/lib/transfer-service";
import { BrokerageError } from "@/lib/brokerage-wallet";
import { settleContactCharges, SettleError } from "@/lib/contact-settle";
import { isChargeOverSettleViolation, isContactAdvanceViolation, CHARGE_OVERSETTLE_MESSAGE, CONTACT_ADVANCE_MESSAGE } from "@/lib/contact-settle-guards";
import { formatINR } from "@/lib/utils";
import { inVehicleCategoryTree } from "@/lib/vehicle-category";
import { inMedicalCategoryTree, type HospitalizationStage, type MedicalRecordKind } from "@/lib/medical";
import { findOrCreateHospital } from "@/lib/medical-server";
import { fmtUnits, netUnits, unitsBetween } from "@/lib/meter-readings";
import { fundByCode, searchFunds, searchStocks } from "@/lib/market-search";
import { computeReminderSchedule, advanceDate } from "@/lib/reminder-schedule";
import { computeAccountBalance } from "@/lib/account-balance";
import { computeAccountAvailableLimit } from "@/lib/card-available-limit";

// ── tokens ───────────────────────────────────────────────────────────────

export function hashSecret(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export function newIngestToken(): string {
  return `kja_${randomBytes(24).toString("base64url")}`;
}

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function newLinkCode(): string {
  const bytes = randomBytes(8);
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

export const LINK_CODE_TTL_MINUTES = 15;

// ── formatting ───────────────────────────────────────────────────────────

const esc = tg.escapeHtml;

export function inr(n: number): string {
  return `₹${n.toLocaleString("en-IN", {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function dayLabel(d: Date): string {
  return d.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

function ymdToDate(ymd: string): Date {
  return new Date(`${ymd}T00:00:00.000Z`);
}

// ── actor: the linked user, as the permission helpers see a session ───

export type Actor = {
  userId: string;
  userName: string;
  workspaceId: string;
  role: "OWNER" | "ADMIN" | "MEMBER" | "SUPER_ADMIN";
  farmEnabled: boolean;
  ownOnly: boolean;
  session: Parameters<typeof canAccessRecord>[0];
};

export async function loadActor(conn: { userId: string; workspaceId: string }): Promise<Actor | null> {
  const m = await prisma.workspaceMember.findUnique({
    where: { workspaceId_userId: { workspaceId: conn.workspaceId, userId: conn.userId } },
    select: {
      role: true,
      permissions: true,
      acceptedAt: true,
      workspace: { select: { farmEnabled: true } },
      user: { select: { name: true } },
    },
  });
  if (!m || !m.acceptedAt) return null;
  const session = {
    user: {
      id: conn.userId,
      activeWorkspaceId: conn.workspaceId,
      role: m.role,
      permissions: mergeWithDefaults(m.permissions),
      farmEnabled: m.workspace.farmEnabled,
    },
  } as Parameters<typeof canAccessRecord>[0];
  const { allowed, ownOnly } = checkRoutePermission(session, "transactions", "write");
  if (!allowed) return null;
  return {
    userId: conn.userId,
    userName: m.user.name,
    workspaceId: conn.workspaceId,
    role: m.role,
    farmEnabled: m.workspace.farmEnabled,
    ownOnly,
    session,
  };
}

// ── source resolution ────────────────────────────────────────────────────

type SourceOption = { key: string; label: string; group?: string };

const CARD_INSTRUMENTS: Instrument[] = ["CREDIT_CARD", "DEBIT_CARD", "CARD"];

const BANK_NAME: Record<BankCode, RegExp> = {
  HDFC: /\bhdfc\b/i,
  ICICI: /\bicici\b/i,
  IDFC: /\bidfc\b/i,
  CANARA: /\bcanara\b/i,
  RBL: /\brbl\b/i,
  CUB: /city\s*union|\bcub\b/i,
};

/**
 * Of several candidates, the one the alert's recipient owns themselves —
 * the alert came to their mailbox — when exactly one fits.
 */
function ownPick<T extends { ownerUserId: string | null; ownerContactId: string | null }>(
  rows: T[],
  userId: string,
): T | null {
  if (rows.length === 1) return rows[0];
  const own = rows.filter((r) => r.ownerUserId === userId && !r.ownerContactId);
  return own.length === 1 ? own[0] : null;
}

/**
 * Which account or card an alert came from: a remembered pick first, then
 * a card whose last4 matches, then a bank account whose name carries the
 * digits ("HDFC 8697"), then the one bank account named after the bank
 * ("Canara Bank · Investment"). Anything else is left for the user to pick.
 */
async function resolveSource(
  connectionId: string,
  actor: Actor,
  p: ParsedTransaction,
): Promise<{ accountId: string | null; cardId: string | null } | null> {
  const key = sourceKeyOf(p);
  const saved = await prisma.bankAlertSource.findUnique({
    where: { connectionId_sourceKey: { connectionId, sourceKey: key } },
    select: {
      accountId: true,
      cardId: true,
      card: { select: { kind: true, accountId: true, parentAccountId: true } },
    },
  });
  if (saved) {
    if (saved.cardId) return { cardId: saved.cardId, accountId: saved.card ? cardPostingAccount(saved.card) : null };
    if (saved.accountId) return { accountId: saved.accountId, cardId: null };
  }
  const visible = visibilityFilter(actor.session, actor.ownOnly);

  if (p.last4 && CARD_INSTRUMENTS.includes(p.instrument)) {
    const cards = await prisma.card.findMany({
      where: {
        workspaceId: actor.workspaceId,
        active: true,
        last4: { endsWith: p.last4 },
        ...(p.instrument === "CREDIT_CARD" ? { kind: "CREDIT" } : {}),
        ...(p.instrument === "DEBIT_CARD" ? { kind: "DEBIT" } : {}),
        ...visible,
      },
      select: { id: true, kind: true, accountId: true, parentAccountId: true, ownerUserId: true, ownerContactId: true },
      take: 5,
    });
    // A debit card with no bank account behind it can't take a posting;
    // its bank account (found below) can.
    const card = ownPick(cards.filter((c) => cardPostingAccount(c)), actor.userId);
    if (card) {
      await rememberSource(connectionId, key, { cardId: card.id });
      return { cardId: card.id, accountId: cardPostingAccount(card) };
    }
  }

  // A bank account — or a debit card the app doesn't know, whose money
  // comes out of that bank's account all the same. Credit-card spends never
  // fall back to a bank account.
  if (p.instrument === "ACCOUNT" || p.instrument === "DEBIT_CARD") {
    const accounts = await prisma.account.findMany({
      where: { workspaceId: actor.workspaceId, active: true, kind: "BANK", ...visible },
      select: { id: true, name: true, ownerUserId: true, ownerContactId: true },
    });
    const byDigits =
      p.last4 && p.last4.length >= 3 ? accounts.filter((a) => a.name.includes(p.last4!)) : [];
    const account =
      (byDigits.length ? ownPick(byDigits, actor.userId) : null) ??
      ownPick(
        accounts.filter((a) => BANK_NAME[p.bank].test(a.name)),
        actor.userId,
      );
    if (account) {
      await rememberSource(connectionId, key, { accountId: account.id });
      return { accountId: account.id, cardId: null };
    }
  }
  return null;
}

async function rememberSource(
  connectionId: string,
  sourceKey: string,
  target: { accountId?: string; cardId?: string },
) {
  await prisma.bankAlertSource.upsert({
    where: { connectionId_sourceKey: { connectionId, sourceKey } },
    create: { connectionId, sourceKey, accountId: target.accountId ?? null, cardId: target.cardId ?? null },
    update: { accountId: target.accountId ?? null, cardId: target.cardId ?? null },
  });
}

/** What the user can pick from: cards first for a card alert, then accounts. */
async function sourceOptionsFor(actor: Actor, instrument: string | null): Promise<SourceOption[]> {
  const visible = visibilityFilter(actor.session, actor.ownOnly);
  const [cards, accounts] = await Promise.all([
    prisma.card.findMany({
      where: { workspaceId: actor.workspaceId, active: true, ...visible },
      select: { id: true, name: true, kind: true, last4: true, accountId: true, parentAccountId: true },
      orderBy: { name: "asc" },
    }),
    prisma.account.findMany({
      where: { workspaceId: actor.workspaceId, active: true, kind: { in: ["BANK", "WALLET", "CASH"] }, ...visible },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);
  const cardOpts = cards
    .filter((c) => cardPostingAccount(c))
    .filter((c) =>
      instrument === "CREDIT_CARD" ? c.kind === "CREDIT" : instrument === "DEBIT_CARD" ? c.kind === "DEBIT" : true,
    )
    .map((c) => ({ key: `card:${c.id}`, label: `💳 ${c.name}${c.last4 ? ` ••${c.last4}` : ""}` }));
  const accountOpts = accounts.map((a) => ({ key: `account:${a.id}`, label: `🏦 ${a.name}` }));
  const ordered =
    instrument === "ACCOUNT" ? [...accountOpts, ...cardOpts] : [...cardOpts, ...accountOpts];
  // Telegram renders ~100 buttons, but past a dozen the list stops being a choice.
  return ordered.slice(0, 12);
}

/** Button labels for source keys, each with what's on it to spend — as the app's pickers show. */
async function labelSourceOptions(keys: string[]): Promise<SourceOption[]> {
  const cardIds = keys.filter((k) => k.startsWith("card:")).map((k) => k.slice(5));
  const accountIds = keys.filter((k) => k.startsWith("account:")).map((k) => k.slice(8));
  const [cards, accounts] = await Promise.all([
    cardIds.length
      ? prisma.card.findMany({
          where: { id: { in: cardIds } },
          select: { id: true, name: true, last4: true, kind: true, accountId: true, parentAccountId: true },
        })
      : [],
    accountIds.length
      ? prisma.account.findMany({ where: { id: { in: accountIds } }, select: { id: true, name: true } })
      : [],
  ]);
  const money = async (accountId: string | null, credit: boolean): Promise<string> => {
    if (!accountId) return "";
    const n = credit ? await computeAccountAvailableLimit(accountId) : (await computeAccountBalance(accountId)).balance;
    return n == null ? "" : ` · ${formatINR(n)}${credit ? " avail" : ""}`;
  };
  const labels = [
    ...(await mapLimit(
      cards,
      4,
      async (c) =>
        [
          `card:${c.id}`,
          `💳 ${c.name}${c.last4 ? ` ••${c.last4}` : ""}${await money(cardPostingAccount(c), c.kind === "CREDIT")}`,
        ] as const,
    )),
    ...(await mapLimit(accounts, 4, async (a) => [`account:${a.id}`, `🏦 ${a.name}${await money(a.id, false)}`] as const)),
  ];
  const names = new Map<string, string>(labels);
  return keys.map((key) => ({ key, label: names.get(key) ?? "(removed)" }));
}

// ── duplicates ───────────────────────────────────────────────────────────

/**
 * Is this money movement already in the books? A transaction on the same
 * account for the same amount within three days that no other alert has
 * claimed — or an autopay subscription that is about to post it.
 */
async function findDuplicate(
  workspaceId: string,
  target: { accountId: string | null; cardId: string | null },
  p: ParsedTransaction,
): Promise<string | null> {
  const on = ymdToDate(p.occurredOn ?? new Date().toISOString().slice(0, 10));
  const from = new Date(on.getTime() - 3 * 86_400_000);
  const to = new Date(on.getTime() + 3 * 86_400_000);
  // A card purchase entered by hand may carry only the card's companion
  // account, so match either.
  const onSource: Prisma.TransactionWhereInput[] = [];
  if (target.cardId) onSource.push({ cardId: target.cardId });
  if (target.accountId) onSource.push({ accountId: target.accountId });
  const where: Prisma.TransactionWhereInput = {
    workspaceId,
    amount: p.amount,
    date: { gte: from, lte: to },
    bankAlert: null,
    AND: [
      { OR: onSource },
      {
        type: {
          in: p.direction === "DEBIT"
            ? ["EXPENSE", "TRANSFER", "INVESTMENT", "HAND_LOAN"]
            : ["INCOME", "TRANSFER", "HAND_LOAN"],
        },
      },
    ],
  };
  const txn = await prisma.transaction.findFirst({
    where,
    select: { description: true, date: true },
    orderBy: { date: "desc" },
  });
  if (txn) return `Already recorded: “${txn.description}” on ${dayLabel(txn.date)}`;

  if (p.direction === "DEBIT") {
    const sub = await prisma.subscription.findFirst({
      where: {
        workspaceId,
        autoPay: true,
        status: "ACTIVE",
        amount: p.amount,
        nextBillingDate: { gte: new Date(on.getTime() - 86_400_000), lte: to },
        ...(target.cardId ? { cardId: target.cardId } : { accountId: target.accountId }),
      },
      select: { name: true },
    });
    if (sub) return `Autopay will record “${sub.name}” for this`;
  }
  return null;
}

// ── hints ────────────────────────────────────────────────────────────────

function hintFor(alert: { channel: string | null; counterparty: string | null; direction: string | null }, userName: string): string | null {
  if (alert.channel === "ATM") {
    return "ATM withdrawal — if you track cash as an account, record a transfer in the app and Skip this.";
  }
  const party = norm(alert.counterparty ?? "");
  if (/\b(cred|cred club|billdesk|bbps|credit card|cc payment)\b/.test(party)) {
    return "Looks like a card bill payment — Skip it if you pay cards from the card's page in the app.";
  }
  const first = norm(userName).split(" ").filter((w) => w.length >= 4)[0];
  if (first && party.includes(first)) {
    return "Looks like a transfer between your own accounts — Skip it and record the transfer in the app.";
  }
  if (/\b(zerodha|groww|upstox|kite|angel one)\b/.test(party)) {
    return "Looks like a broker top-up — record it as a transfer to the brokerage wallet in the app, and Skip this.";
  }
  return null;
}

// ── rendering ────────────────────────────────────────────────────────────

const alertInclude = {
  account: { select: { name: true } },
  card: { select: { name: true } },
  transaction: {
    select: {
      description: true,
      type: true,
      category: { select: { name: true, parent: { select: { name: true } } } },
      splits: {
        select: { amount: true, isRecoverable: true, contact: { select: { name: true } } },
      },
    },
  },
  connection: { select: { telegramChatId: true, user: { select: { name: true } } } },
} satisfies Prisma.BankAlertInclude;

type AlertWithView = Prisma.BankAlertGetPayload<{ include: typeof alertInclude }>;

function splitSummary(
  splits: Array<{ amount: Prisma.Decimal | number; isRecoverable: boolean; contact: { name: string } }>,
): string {
  return splits
    .map((s) => `${esc(s.contact.name)} ${inr(Number(s.amount))}${s.isRecoverable ? " (owes)" : ""}`)
    .join(", ");
}

async function renderAlert(a: AlertWithView): Promise<{ html: string; keyboard: tg.Keyboard }> {
  const fund = fundDetails(a.details);
  if (fund) return renderFundAlert(a, fund);
  const amount = a.amount == null ? null : Number(a.amount);
  const lines: string[] = [];
  const head =
    a.direction === "CREDIT"
      ? a.isRefund
        ? "↩️ <b>Refund"
        : "💰 <b>Credit"
      : "💸 <b>Debit";
  lines.push(`${head} ${amount == null ? "" : inr(amount)}</b>`);
  const src = a.bank
    ? describeSource({ bank: a.bank as BankCode, instrument: a.instrument as Instrument, last4: a.last4 })
    : a.sender;
  const target = a.card?.name ?? a.account?.name;
  lines.push(target ? `${esc(src)} → <b>${esc(target)}</b>` : `${esc(src)} — <i>which account is this?</i>`);
  if (a.counterparty) lines.push(`${a.direction === "CREDIT" ? "From" : "To"}: ${esc(a.counterparty)}`);
  const when = a.occurredOn ? dayLabel(a.occurredOn) : dayLabel(a.receivedAt);
  lines.push(`${when}${a.channel ? ` · ${a.channel}` : ""}`);

  const keyboard: tg.Keyboard = [];
  const base = tg.miniAppBaseUrl();
  if (a.status === BankAlertStatus.PENDING) {
    const hint = hintFor(a, a.connection.user.name);
    if (hint) lines.push("", `<i>${esc(hint)}</i>`);
    if (base) keyboard.push([{ text: "📝 Fill in", web_app: { url: `${base}/tg/alert?id=${a.id}` } }]);
    if (!target) {
      lines.push(
        "",
        base
          ? "Tap <b>📝 Fill in</b> to check the details and save — or pick the account below and reply with <code>title | description | members</code>."
          : "Pick the account below, then reply to this message with <code>title | description | members</code>.",
      );
      const opts = await labelSourceOptions(a.sourceOptions);
      for (let i = 0; i < opts.length; i += 2) {
        keyboard.push(
          opts.slice(i, i + 2).map((o, j) => ({ text: o.label.slice(0, 56), callback_data: `src:${a.id}:${i + j}` })),
        );
      }
    } else {
      lines.push(
        "",
        base
          ? "Tap <b>📝 Fill in</b> to check the details and save — or reply with <code>title | description | members</code>."
          : "Reply with <code>title | description | members</code> · /help",
      );
    }
    keyboard.push([{ text: "⏭ Skip", callback_data: `sk:${a.id}` }]);
  } else if (a.status === BankAlertStatus.RECORDED && a.transaction) {
    const t = a.transaction;
    const cat = t.category
      ? categoryLabel({ id: "", name: t.category.name, parentName: t.category.parent?.name ?? null })
      : t.type === "TRANSFER"
        ? "Transfer"
        : "no category";
    lines.push("", `✅ <b>Recorded</b> · ${esc(cat)} · “${esc(t.description)}”`);
    if (t.splits.length) lines.push(`👥 ${splitSummary(t.splits)}`);
  } else if (a.status === BankAlertStatus.RECORDED) {
    lines.push("", "✅ Recorded (the transaction has since been deleted)");
  } else if (a.status === BankAlertStatus.ALREADY_RECORDED) {
    lines.push(
      "",
      a.transaction ? `☑️ <b>Already recorded</b> · “${esc(a.transaction.description)}”` : "☑️ <b>Already recorded</b>",
    );
  } else if (a.status === BankAlertStatus.SKIPPED) {
    const why = a.skipReason && a.skipReason in SKIP_REASONS ? SKIP_REASONS[a.skipReason as SkipReason] : null;
    lines.push("", why ? `⏭ Skipped · ${esc(why)}` : "⏭ Skipped");
  } else if (a.status === BankAlertStatus.DUPLICATE) {
    lines.push("", `🔁 ${esc(a.note ?? "Looks already recorded")}`);
    keyboard.push([
      { text: "📝 Record anyway", callback_data: `rec:${a.id}` },
      { text: "👍 Yes, it's recorded", callback_data: `ok:${a.id}` },
    ]);
  }
  return { html: lines.join("\n"), keyboard };
}

async function loadAlert(id: string): Promise<AlertWithView | null> {
  return prisma.bankAlert.findUnique({ where: { id }, include: alertInclude });
}

/** Post the alert to the chat, or refresh the message already posted. */
async function pushAlert(alertId: string, opts: { forceNew?: boolean; keepButtons?: boolean } = {}) {
  const a = await loadAlert(alertId);
  const chatId = a?.connection.telegramChatId;
  if (!a || !chatId) return;
  const view = await renderAlert(a);
  if (a.telegramMessageId && !opts.forceNew) {
    try {
      await tg.editMessage(chatId, a.telegramMessageId, view.html, view.keyboard);
      return;
    } catch (e) {
      // Too old to edit, or deleted in the chat — post it again below.
      console.warn("[bank-alerts] edit failed, re-posting", e);
    }
  }
  const sent = await tg.sendMessage(chatId, view.html, { keyboard: view.keyboard });
  await prisma.bankAlert.update({ where: { id: a.id }, data: { telegramMessageId: sent.message_id } });
}

// ── ingest ───────────────────────────────────────────────────────────────

export type IngestMessage = {
  messageId: string;
  sender: string;
  subject: string;
  receivedAt: string;
  body: string;
};

export type IngestResult = {
  messageId: string;
  status: BankAlertStatus | "ALREADY_SEEN";
  alertId?: string;
  note?: string;
  /** An alert already stored, rewritten from this posting of its email. */
  reread?: boolean;
};

export class IngestAuthError extends Error {}

export async function connectionForIngestToken(token: string) {
  if (!token || token.length < 20) return null;
  return prisma.bankAlertConnection.findUnique({ where: { ingestTokenHash: hashSecret(token) } });
}

export async function ingestAlerts(
  conn: { id: string; userId: string; workspaceId: string; telegramChatId: string | null },
  messages: IngestMessage[],
): Promise<IngestResult[]> {
  const actor = await loadActor(conn);
  if (!actor) throw new IngestAuthError("This connection's user can no longer record transactions in its workspace");

  const results: IngestResult[] = [];
  for (const msg of messages) {
    const seen = await prisma.bankAlert.findUnique({
      where: { connectionId_messageId: { connectionId: conn.id, messageId: msg.messageId } },
      select: { id: true, status: true, transactionId: true, amount: true, direction: true, reference: true, sourceKey: true },
    });
    if (seen) {
      results.push(
        (await rereadAlert(conn, actor, msg, seen)) ?? { messageId: msg.messageId, status: "ALREADY_SEEN", alertId: seen.id },
      );
      continue;
    }
    const invest = parseInvestEmail(msg);
    const stored = invest ? storeInvestAlerts(conn, actor, msg, invest) : storeAlert(conn, actor, msg, parseAlert(msg));
    const result = await stored.catch(async (e) => {
      if ((e as { code?: string }).code !== "P2002") throw e;
      const row = await prisma.bankAlert.findUnique({
        where: { connectionId_messageId: { connectionId: conn.id, messageId: msg.messageId } },
        select: { id: true },
      });
      return { messageId: msg.messageId, status: "ALREADY_SEEN" as const, alertId: row?.id };
    });
    results.push(result);
  }
  await prisma.bankAlertConnection.update({ where: { id: conn.id }, data: { lastIngestAt: new Date() } });
  return results;
}

/**
 * The same email posted again for an alert nothing was recorded from — the
 * agent re-posts after a parser fix, or when a body had gone out under its
 * neighbour's Message-ID. When the email now reads as a transaction the
 * alert doesn't show (it was set aside, couldn't be read, or carries other
 * figures), the alert is rewritten from it and sent to Telegram afresh.
 * Null when there is nothing to change.
 */
async function rereadAlert(
  conn: { id: string; workspaceId: string; telegramChatId: string | null },
  actor: Actor,
  msg: IngestMessage,
  seen: {
    id: string;
    status: BankAlertStatus;
    transactionId: string | null;
    amount: Prisma.Decimal | null;
    direction: BankAlertDirection | null;
    reference: string | null;
    sourceKey: string | null;
  },
): Promise<IngestResult | null> {
  if (seen.transactionId) return null;
  const open =
    seen.status === BankAlertStatus.UNPARSED ||
    seen.status === BankAlertStatus.IGNORED ||
    seen.status === BankAlertStatus.PENDING ||
    seen.status === BankAlertStatus.DUPLICATE;
  if (!open || parseInvestEmail(msg)) return null;
  const parsed = parseAlert(msg);
  if (parsed.kind !== "TRANSACTION") return null;
  const shown = seen.status === BankAlertStatus.PENDING || seen.status === BankAlertStatus.DUPLICATE;
  // Already carries these figures: shown as it should be, or the bank's
  // second copy of a confirmation, set aside with them (see findTwin).
  if (
    seen.amount != null &&
    Number(seen.amount) === parsed.amount &&
    seen.direction === parsed.direction &&
    (seen.reference ?? null) === (parsed.reference ?? null) &&
    seen.sourceKey === sourceKeyOf(parsed)
  ) {
    return null;
  }
  const r = await storeAlert(conn, actor, msg, parsed, { id: seen.id, shown });
  return { ...r, reread: true };
}

const TWIN_WINDOW_MS = 3 * 86_400_000;

/**
 * Another email of the same bank reporting this very movement: same source,
 * reference, amount and direction, under a different Message-ID. City Union
 * mails each transfer confirmation twice, seconds apart; one alert is
 * enough. Copies already set aside don't count, so the first one stands.
 */
async function findTwin(
  connectionId: string,
  msg: IngestMessage,
  parsed: ParsedTransaction,
  exceptId?: string,
): Promise<{ id: string } | null> {
  if (!parsed.reference) return null;
  const at = new Date(msg.receivedAt).getTime();
  return prisma.bankAlert.findFirst({
    where: {
      connectionId,
      messageId: { not: msg.messageId },
      ...(exceptId ? { id: { not: exceptId } } : {}),
      status: { not: BankAlertStatus.IGNORED },
      sourceKey: sourceKeyOf(parsed),
      reference: parsed.reference,
      amount: parsed.amount,
      direction: parsed.direction,
      receivedAt: { gte: new Date(at - TWIN_WINDOW_MS), lte: new Date(at + TWIN_WINDOW_MS) },
    },
    select: { id: true },
  });
}

async function storeAlert(
  conn: { id: string; workspaceId: string; telegramChatId: string | null },
  actor: Actor,
  msg: IngestMessage,
  parsed: ReturnType<typeof parseAlert>,
  /**
   * Rewrite this alert instead of creating one (see rereadAlert). `shown`:
   * it is on Telegram as an alert to act on.
   */
  rewrite?: { id: string; shown: boolean },
): Promise<IngestResult> {
  const base = {
    workspaceId: conn.workspaceId,
    connectionId: conn.id,
    messageId: msg.messageId,
    sender: msg.sender.slice(0, 200),
    subject: msg.subject.slice(0, 300),
    receivedAt: new Date(msg.receivedAt),
  };

  if (parsed.kind !== "TRANSACTION") {
    const status = parsed.kind === "UNKNOWN" ? BankAlertStatus.UNPARSED : BankAlertStatus.IGNORED;
    const row = await prisma.bankAlert.create({
      data: {
        ...base,
        status,
        note: parsed.reason,
        bank: parsed.bank,
        // Kept for UNPARSED only, so a new format can be turned into a rule.
        excerpt: status === BankAlertStatus.UNPARSED ? msg.body.replace(/\s+/g, " ").slice(0, 1500) : null,
      },
    });
    if (status === BankAlertStatus.UNPARSED && conn.telegramChatId) {
      await tg
        .sendMessage(
          conn.telegramChatId,
          `📩 Couldn't read an alert from ${esc(parsed.bank ?? msg.sender)}:\n<i>${esc(msg.subject)}</i>\nIt's kept in Settings → Bank alerts. Record it in the app if it's a transaction.`,
        )
        .catch((e) => console.warn("[bank-alerts] telegram send failed", e));
    }
    return { messageId: msg.messageId, status, alertId: row.id, note: parsed.reason };
  }

  const target = await resolveSource(conn.id, actor, parsed);
  // An alert already on Telegram stays there, with its new figures.
  const twin = rewrite?.shown ? null : await findTwin(conn.id, msg, parsed, rewrite?.id);
  const duplicate = !twin && target ? await findDuplicate(conn.workspaceId, target, parsed) : null;
  const options = target ? [] : (await sourceOptionsFor(actor, parsed.instrument)).map((o) => o.key);
  // The figures are kept on a second copy too, so the Bank alerts page
  // shows what it was and "It's a transaction" can bring it back.
  const note = twin ? `Second copy of an alert already shown (reference ${parsed.reference})` : duplicate;

  const data = {
    ...base,
    status: twin ? BankAlertStatus.IGNORED : duplicate ? BankAlertStatus.DUPLICATE : BankAlertStatus.PENDING,
    note,
    excerpt: parsed.excerpt.slice(0, 600),
    bank: parsed.bank,
    instrument: parsed.instrument,
    last4: parsed.last4,
    sourceKey: sourceKeyOf(parsed),
    direction: parsed.direction,
    amount: parsed.amount,
    occurredOn: parsed.occurredOn ? ymdToDate(parsed.occurredOn) : null,
    counterparty: parsed.counterparty,
    reference: parsed.reference,
    channel: parsed.channel,
    isRefund: !!parsed.isRefund,
    accountId: target?.accountId ?? null,
    cardId: target?.cardId ?? null,
    sourceOptions: options,
  };
  const row = rewrite
    ? await prisma.bankAlert.update({
        where: { id: rewrite.id },
        data: { ...data, categoryOptions: [], details: Prisma.DbNull, skipReason: null, resolvedAt: null, transactionId: null },
      })
    : await prisma.bankAlert.create({ data });
  if (twin) return { messageId: msg.messageId, status: row.status, alertId: row.id, note: note ?? undefined };
  try {
    // A rewritten alert gets a fresh message: an edit of one already read
    // would go unnoticed.
    await pushAlert(row.id, { forceNew: !!rewrite });
  } catch (e) {
    // The alert is safe in the DB; /pending or the Settings page resends it.
    console.warn("[bank-alerts] telegram send failed", e);
  }
  return { messageId: msg.messageId, status: row.status, alertId: row.id, note: note ?? undefined };
}

// ── recording ────────────────────────────────────────────────────────────

/**
 * A refusal to show the user. `message` is Telegram HTML; `plain` is the
 * same words for the web form when the HTML version escapes a name.
 */
class ReplyError extends Error {
  constructor(
    message: string,
    public plain?: string,
  ) {
    super(message);
  }
}

/** A plain-text refusal, escaped for Telegram. */
function refusal(text: string): ReplyError {
  return new ReplyError(esc(text), text);
}

type FullCategory = CategoryRow & { parentCategoryId: string | null; group: string | null; isDefault: boolean };

async function categoriesFor(actor: Actor, type: "EXPENSE" | "INCOME"): Promise<FullCategory[]> {
  const farmParentIds = actor.farmEnabled ? [] : await resolveFarmParentCategoryIds();
  const rows = await prisma.category.findMany({
    where: {
      OR: [{ workspaceId: null, isDefault: true }, { workspaceId: actor.workspaceId }],
      types: { has: type },
      ...(farmParentIds.length
        ? {
            AND: [
              { id: { notIn: farmParentIds } },
              { OR: [{ parentCategoryId: null }, { parentCategoryId: { notIn: farmParentIds } }] },
            ],
          }
        : {}),
    },
    select: {
      id: true,
      name: true,
      parentCategoryId: true,
      group: true,
      isDefault: true,
      parent: { select: { name: true } },
    },
    orderBy: [{ group: "asc" }, { name: "asc" }],
  });
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    parentName: r.parent?.name ?? null,
    parentCategoryId: r.parentCategoryId,
    group: r.group,
    isDefault: r.isDefault,
  }));
}

type SplitRow = { contactId: string; amount: number; isRecoverable: boolean };

async function resolveMembers(actor: Actor, total: number, members: ReplyMember[]): Promise<SplitRow[]> {
  if (members.length === 0) return [];
  const contacts = await prisma.contact.findMany({
    where: { workspaceId: actor.workspaceId, active: true },
    select: { id: true, name: true, relationship: true },
  });
  const problems: string[] = [];
  const ids = new Map<ReplyMember, string>();
  for (const m of members) {
    if (m.isMe) continue;
    const r = matchContact(m.name, contacts);
    if (r.kind === "MATCH") ids.set(m, r.contact.id);
    else if (r.kind === "AMBIGUOUS") {
      problems.push(
        `“${esc(m.name)}” could be ${r.candidates.map((c) => esc(c.name)).join(" or ")} — type the full name`,
      );
    } else problems.push(`No contact named “${esc(m.name)}”`);
  }
  if (problems.length) throw new ReplyError(problems.join("\n"));
  const used = Array.from(ids.values());
  if (new Set(used).size !== used.length) throw new ReplyError("Two members point at the same contact");

  const alloc = allocateShares(total, members);
  if ("error" in alloc) throw new ReplyError(esc(alloc.error));
  return alloc.shares
    .filter((s) => !s.member.isMe)
    .map((s) => ({ contactId: ids.get(s.member)!, amount: s.amount, isRecoverable: s.member.owes }));
}

export type Conn = { id: string; userId: string; workspaceId: string; telegramChatId: string | null };

type Prepared = {
  actor: Actor;
  alert: NonNullable<Awaited<ReturnType<typeof prisma.bankAlert.findUnique>>>;
  amount: number;
  type: "EXPENSE" | "INCOME";
  accountId: string | null;
  cardKind: "DEBIT" | "CREDIT" | null;
};

/**
 * Everything that must hold before an alert can become a transaction — the
 * same access rules POST /api/transactions applies: the card or account is
 * in this workspace and visible to the user.
 */
async function prepareRecord(conn: Conn, alertId: string): Promise<Prepared> {
  const actor = await loadActor(conn);
  if (!actor) throw new ReplyError("You can no longer record transactions in this workspace.");
  const alert = await prisma.bankAlert.findUnique({ where: { id: alertId } });
  if (!alert || alert.connectionId !== conn.id) throw new ReplyError("Alert not found.");
  if (alert.status === BankAlertStatus.DUPLICATE) {
    throw new ReplyError(`${alert.note ?? "This looks already recorded"}. Tap “Record anyway” on the alert first if it's a different one.`);
  }
  if (alert.status !== BankAlertStatus.PENDING) throw new ReplyError("This alert has already been handled.");
  if (!alert.accountId && !alert.cardId) throw new ReplyError("Pick the account for this alert first.");
  if (alert.amount == null || !alert.direction) throw new ReplyError("This alert has no amount.");

  let accountId = alert.accountId;
  let cardKind: "DEBIT" | "CREDIT" | null = null;
  if (alert.cardId) {
    const card = await prisma.card.findUnique({
      where: { id: alert.cardId },
      select: {
        workspaceId: true,
        name: true,
        last4: true,
        accountId: true,
        parentAccountId: true,
        kind: true,
        ownerUserId: true,
        sharedWithUserIds: true,
      },
    });
    if (!card || card.workspaceId !== actor.workspaceId) throw new ReplyError("That card no longer exists.");
    if (!canAccessRecord(actor.session, card)) throw new ReplyError("You don't have access to that card.");
    // The card's own account, or the bank account a debit card draws on —
    // never nothing, which would record money that moves no balance.
    accountId = cardPostingAccount(card);
    if (!accountId) throw refusal(`${card.name}${card.last4 ? ` ••${card.last4}` : ""} ${UNLINKED_DEBIT_CARD}`);
    cardKind = card.kind;
  }
  if (accountId) {
    const account = await prisma.account.findUnique({
      where: { id: accountId },
      select: { workspaceId: true, kind: true, ownerUserId: true, sharedWithUserIds: true },
    });
    if (!account || account.workspaceId !== actor.workspaceId) throw new ReplyError("That account no longer exists.");
    if (!canAccessRecord(actor.session, account)) throw new ReplyError("You don't have access to that account.");
    if (account.kind === "BROKERAGE" && !fundDetails(alert.details)) {
      throw new ReplyError("Brokerage wallets take trades and transfers only — record this one in the app.");
    }
  }
  return {
    actor,
    alert,
    amount: Number(alert.amount),
    type: alert.direction === "DEBIT" ? "EXPENSE" : "INCOME",
    accountId,
    cardKind,
  };
}

function assertCategoryAllowed(prep: Prepared, category: CategoryRow | null) {
  if (category && prep.actor.farmEnabled && prep.type === "EXPENSE" && category.name.toLowerCase() === "wage") {
    throw new ReplyError("Wages are paid against a worker — record this one from the Wages page.");
  }
}

/** A masked UPI id ("****9663@cub") says nothing as a description. */
function readablePayee(counterparty: string | null): string | null {
  return counterparty && !counterparty.includes("*") ? counterparty : null;
}

/** The day the money moved: the date in the body, else the IST day it arrived. */
function alertDate(alert: { occurredOn: Date | null; receivedAt: Date }): Date {
  return alert.occurredOn ?? ymdToDate(istDate(alert.receivedAt.toISOString()));
}

/** A vehicle expense's vehicle, and for fuel what was filled. */
type VehicleTag = {
  id: string;
  name: string;
  fuelQuantity: number | null;
  fuelUnit: string;
  fuelOdometer: number | null;
};

/** The unit a vehicle is filled in: kWh for an EV, kg of CNG, else litres — as the dialog picks it. */
function fuelUnitFor(fuelType: string | null): string {
  return fuelType === "ELECTRIC" ? "kWh" : fuelType === "CNG" ? "kg" : "L";
}

/** A medical bill's visit — the record it rolls up under, the stage of a hospitalization, and how to say it. */
type MedicalTag = {
  recordId: string;
  stage: HospitalizationStage | null;
  /** "Amma · Dental @ Smile Dental Care" */
  label: string;
};

/** Write the transaction (and its splits and charges) and close the alert. */
async function writeRecord(
  prep: Prepared,
  input: {
    category: CategoryRow | null;
    description: string;
    splits: SplitRow[];
    suggestions: CategoryRow[];
    /** The form's date; otherwise the alert's own. */
    date?: Date;
    vehicle?: VehicleTag | null;
    medical?: MedicalTag | null;
  },
): Promise<void> {
  const { actor, alert, amount, type, accountId, cardKind } = prep;
  const { category, description, splits } = input;
  // Money out can't take an account below zero or a card past its limit —
  // the rule the app's pickers apply by greying those rows out.
  if (type === "EXPENSE" && accountId) {
    const short = await shortfall(accountId, amount);
    if (short) throw refusal(short);
  }
  const isSingle = splits.length === 1;
  const chargeType: MemberChargeType =
    splits.length === 0
      ? MemberChargeType.NONE
      : splits.some((s) => s.isRecoverable)
        ? MemberChargeType.RECOVERABLE
        : MemberChargeType.GIFT;
  const date = input.date ?? alertDate(alert);

  await prisma.$transaction(async (tx) => {
    // Claim the alert first: a webhook retry, a second tap or the form and a
    // text reply racing must not record the same money twice.
    const claimed = await tx.bankAlert.updateMany({
      where: { id: alert.id, status: BankAlertStatus.PENDING },
      data: { status: BankAlertStatus.RECORDED, resolvedAt: new Date() },
    });
    if (claimed.count !== 1) throw new ReplyError("This alert has already been handled.");

    const chargeIds: Array<string | null> = [];
    for (const s of splits) {
      if (!s.isRecoverable) {
        chargeIds.push(null);
        continue;
      }
      const mc = await tx.memberCharge.create({
        data: {
          workspaceId: actor.workspaceId,
          beneficiaryContactId: s.contactId,
          amount: s.amount,
          status: MemberChargeStatus.OUTSTANDING,
        },
      });
      chargeIds.push(mc.id);
    }
    const txn = await tx.transaction.create({
      data: {
        workspaceId: actor.workspaceId,
        type,
        // A merchant reversal on a credit card is what the dialog files as REFUND.
        kind: alert.isRefund && cardKind === "CREDIT" && type === "INCOME" ? "REFUND" : null,
        amount,
        description: description.slice(0, 200),
        date,
        categoryId: category?.id ?? null,
        accountId,
        cardId: alert.cardId,
        beneficiaryContactId: isSingle ? splits[0].contactId : null,
        memberChargeType: chargeType,
        goldForm: category?.name.toLowerCase() === "gold/jewellery" && type === "EXPENSE" ? "ORNAMENT" : null,
        vehicleId: input.vehicle?.id ?? null,
        fuelQuantity: input.vehicle?.fuelQuantity ?? null,
        fuelUnit: input.vehicle?.fuelQuantity != null ? input.vehicle.fuelUnit : null,
        fuelOdometer: input.vehicle?.fuelOdometer ?? null,
        medicalRecordId: input.medical?.recordId ?? null,
        hospitalizationStage: input.medical?.stage ?? null,
        userId: actor.userId,
        createdByUserId: actor.userId,
      },
    });
    if (splits.length) {
      await tx.transactionSplit.createMany({
        data: splits.map((s, i) => ({
          workspaceId: actor.workspaceId,
          transactionId: txn.id,
          contactId: s.contactId,
          amount: s.amount,
          isRecoverable: s.isRecoverable,
          memberChargeId: chargeIds[i],
        })),
      });
    }
    await tx.bankAlert.update({
      where: { id: alert.id },
      data: { transactionId: txn.id, categoryOptions: input.suggestions.map((c) => c.id), note: null },
    });
  });

  await pushAlert(alert.id).catch((e) => console.warn("[bank-alerts] refresh failed", e));
}

async function confirmationHtml(
  prep: Prepared,
  input: {
    category: CategoryRow | null;
    description: string;
    splits: SplitRow[];
    vehicle?: VehicleTag | null;
    medical?: MedicalTag | null;
  },
): Promise<string> {
  const { category, description, splits, vehicle, medical } = input;
  const parts = [
    `✅ Recorded ${inr(prep.amount)} · ${category ? esc(categoryLabel(category)) : "no category"} · “${esc(description)}”`,
  ];
  if (vehicle) {
    const fill = [
      vehicle.fuelQuantity != null ? `${vehicle.fuelQuantity} ${vehicle.fuelUnit}` : null,
      vehicle.fuelOdometer != null ? `${vehicle.fuelOdometer.toLocaleString("en-IN")} km` : null,
    ].filter(Boolean);
    parts.push(`🚗 ${esc(vehicle.name)}${fill.length ? ` · ${fill.join(" · ")}` : ""}`);
  }
  if (medical) parts.push(`🩺 ${esc(medical.label)}`);
  if (splits.length) {
    const names = await prisma.contact.findMany({
      where: { id: { in: splits.map((s) => s.contactId) } },
      select: { id: true, name: true },
    });
    const byId = new Map(names.map((n) => [n.id, n.name]));
    parts.push(`👥 ${splitSummary(splits.map((s) => ({ ...s, contact: { name: byId.get(s.contactId) ?? "?" } })))}`);
  }
  return parts.join("\n");
}

async function recordFromReply(
  conn: Conn,
  alertId: string,
  reply: { title: string; description: string; members: ReplyMember[] },
): Promise<{ html: string; keyboard?: tg.Keyboard }> {
  const prep = await prepareRecord(conn, alertId);
  if (fundDetails(prep.alert.details)) {
    throw new ReplyError("Tap <b>📝 Fill in</b> to record this purchase — it needs the holding and units, which a text reply can't carry.");
  }
  if (prep.type === "INCOME" && reply.members.length > 0) {
    throw new ReplyError(
      "Members can only be split on a debit. Reply with just <code>title | description</code>, or Skip and record it in the app (e.g. as money a contact paid back).",
    );
  }

  let category: CategoryRow | null = null;
  let suggestions: CategoryRow[] = [];
  if (reply.title) {
    const m = matchCategory(reply.title, await categoriesFor(prep.actor, prep.type));
    if (m.kind === "MATCH") category = m.category;
    else suggestions = m.suggestions;
  }
  assertCategoryAllowed(prep, category);

  const splits = prep.type === "EXPENSE" ? await resolveMembers(prep.actor, prep.amount, reply.members) : [];
  const payee = readablePayee(prep.alert.counterparty);
  const description =
    reply.description || (category ? payee : null) || reply.title || payee || prep.alert.counterparty || "Bank alert";

  const input = { category, description, splits, suggestions };
  await writeRecord(prep, input);

  let html = await confirmationHtml(prep, input);
  let keyboard: tg.Keyboard | undefined;
  if (reply.title && !category) {
    html += suggestions.length
      ? `\nNo single category matched “${esc(reply.title)}” — tap one to set it:`
      : `\nNo category matched “${esc(reply.title)}”, so it's uncategorised. Set it in the app.`;
    if (suggestions.length) {
      keyboard = [];
      for (let i = 0; i < suggestions.length; i += 2) {
        keyboard.push(
          suggestions.slice(i, i + 2).map((c, j) => ({
            text: `🏷 ${categoryLabel(c)}`.slice(0, 40),
            callback_data: `cat:${alertId}:${i + j}`,
          })),
        );
      }
    }
  }
  return { html, keyboard };
}

// ── the Fill-in form (Telegram Mini App) ─────────────────────────────────

export class FormError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

/** The connection whose Telegram chat this Mini App user is. */
export async function connectionForTelegramUser(telegramUserId: string) {
  // A bot's private chat id is the user's id.
  return prisma.bankAlertConnection.findUnique({ where: { telegramChatId: telegramUserId } });
}

/**
 * What the form starts with: the category and description of the last alert
 * from this payee that was recorded (as the transaction reads now, so a
 * later fix in the app carries over), else a category guessed from the
 * payee's name. Always editable — nothing is saved until the form is.
 */
async function formPrefill(
  conn: Conn,
  a: { id: string; counterparty: string | null; direction: BankAlertDirection | null },
  categories: FullCategory[],
): Promise<{ categoryId: string | null; description: string; note: string | null }> {
  const payee = a.counterparty?.trim() || null;
  if (payee) {
    const last = await prisma.bankAlert.findFirst({
      where: {
        connectionId: conn.id,
        id: { not: a.id },
        status: BankAlertStatus.RECORDED,
        direction: a.direction,
        counterparty: { equals: payee, mode: "insensitive" },
        transactionId: { not: null },
      },
      orderBy: { receivedAt: "desc" },
      select: { transaction: { select: { categoryId: true, description: true, date: true } } },
    });
    const t = last?.transaction;
    if (t) {
      const known = t.categoryId && categories.some((c) => c.id === t.categoryId);
      return {
        categoryId: known ? t.categoryId : null,
        description: t.description,
        note: `Filled in from your last ${a.direction === "CREDIT" ? "credit from" : "payment to"} ${payee} (${dayLabel(t.date)})`,
      };
    }
  }
  const readable = readablePayee(payee);
  const guess = categoryFromPayee(readable, categories);
  return {
    categoryId: guess?.id ?? null,
    description: readable ?? "",
    note: guess ? `Category guessed from “${readable}”` : null,
  };
}

/**
 * The contact the last alert from this payee was recorded against — as a
 * transfer to or from them, or a settlement with them — so a regular
 * payment to a person fills itself in the second time.
 */
async function lastPayeeContact(
  conn: Conn,
  a: { id: string; counterparty: string | null },
): Promise<string | null> {
  const payee = a.counterparty?.trim();
  if (!payee) return null;
  const last = await prisma.bankAlert.findFirst({
    where: {
      connectionId: conn.id,
      id: { not: a.id },
      status: BankAlertStatus.RECORDED,
      counterparty: { equals: payee, mode: "insensitive" },
      transactionId: { not: null },
    },
    orderBy: { receivedAt: "desc" },
    select: {
      transaction: {
        select: {
          categoryId: true,
          beneficiaryContactId: true,
          transfer: { select: { fromContactId: true, toContactId: true } },
        },
      },
    },
  });
  const t = last?.transaction;
  if (!t) return null;
  if (t.transfer) return t.transfer.toContactId ?? t.transfer.fromContactId ?? null;
  // A settlement: no category, the contact on the row.
  return !t.categoryId ? t.beneficiaryContactId : null;
}

/** Everything the Fill-in form needs to render, in one round trip. */
export async function formView(conn: Conn, alertId: string) {
  const actor = await loadActor(conn);
  if (!actor) throw new FormError("You can no longer record transactions in this workspace.", 403);
  const a = await prisma.bankAlert.findUnique({
    where: { id: alertId },
    include: {
      transaction: {
        select: {
          description: true,
          category: { select: { name: true, parent: { select: { name: true } } } },
        },
      },
    },
  });
  if (!a || a.connectionId !== conn.id) throw new FormError("Alert not found.", 404);
  const type = a.direction === "CREDIT" ? "INCOME" : "EXPENSE";
  const [funding, categories, contactRows, owed] = await Promise.all([
    fundingView(actor),
    categoriesFor(actor, type),
    prisma.contact.findMany({
      where: { workspaceId: actor.workspaceId, active: true },
      select: { id: true, name: true, favorite: true },
      orderBy: [{ favorite: "desc" }, { name: "asc" }],
    }),
    contactBalances(actor.workspaceId),
  ]);
  const contacts = contactRows.map((c) => ({
    ...c,
    owesMe: owed.get(c.id)?.owesMe ?? 0,
    iOwe: owed.get(c.id)?.iOwe ?? 0,
  }));
  const [prefill, insight, lastContact] = await Promise.all([
    formPrefill(conn, a, categories),
    alertInsight(conn, actor, a),
    lastPayeeContact(conn, a),
  ]);

  // The account the alert's money moves through: a card's own, or the bank
  // account a debit card draws on. A card with neither can't be recorded
  // against, so the form asks for the account instead.
  const card = a.cardId ? funding.cards.find((c) => c.id === a.cardId) : undefined;
  const unlinkedCard = !!card && !card.accountId;
  const source = a.cardId ? (unlinkedCard ? null : `card:${a.cardId}`) : a.accountId ? `account:${a.accountId}` : null;

  const targets = funding.accounts.map((t) => ({ key: `account:${t.id}`, label: t.name, kind: t.kind }));
  const pairAccount = insight.pair?.kind === "transfer" ? insight.pair.alert.accountId : null;
  const hintTarget =
    insight.hint === "broker"
      ? targets.find((t) => t.kind === "BROKERAGE")
      : insight.hint === "wallet"
        ? targets.find((t) => t.kind === "WALLET" && !!insight.walletMatch && walletPhrase(t.label) === insight.walletMatch)
        : undefined;
  const transferLike =
    insight.pair?.kind === "transfer" || insight.hint === "transfer" || insight.hint === "broker" || insight.hint === "wallet";
  const known = (id: string | null) => (id && contacts.some((c) => c.id === id) ? id : null);
  // A payee recorded against a contact before, else a payee whose name is a
  // contact's — unless the payee reads like a shop the category list knows.
  const byName = prefill.note?.startsWith("Filled in") || prefill.categoryId ? null : contactFromPayee(readablePayee(a.counterparty), contacts);
  const suggestedContact = known(lastContact) ?? byName?.id ?? null;
  const fund = fundDetails(a.details);
  const canBuy = type === "EXPENSE" && !fund && checkRoutePermission(actor.session, "investments", "write").allowed;
  const canCardPay = type === "EXPENSE" && !a.cardId && !fund;
  const canSeeMedical = type === "EXPENSE" && !fund && checkRoutePermission(actor.session, "medical", "read").allowed;
  const [invest, vehicleRows, buyHoldings, bills, utility, hospitals, medicalRecords] = await Promise.all([
    fund ? fundFormView(conn, actor, a, fund) : null,
    // The vehicles a vehicle expense can be tagged to — the transaction
    // dialog's list, for whoever may see the Vehicles page.
    type === "EXPENSE" && !fund && checkRoutePermission(actor.session, "vehicles", "read").allowed
      ? prisma.vehicle.findMany({
          where: { workspaceId: actor.workspaceId },
          orderBy: [{ active: "desc" }, { createdAt: "desc" }],
          select: { id: true, name: true, kind: true, registrationNo: true, fuelType: true, active: true },
        })
      : [],
    // A debit can be recorded as an investment, as the transaction page's
    // Invest tab does: into one of these, or a new holding.
    canBuy ? fundHoldings(actor, ["STOCK", "MUTUAL_FUND", "SIP"]) : null,
    // A card bill payment: each card's current bill, so the form can show
    // it and take what the bank didn't pay as points / cashback.
    canCardPay ? creditCardBills(funding) : ({} as Awaited<ReturnType<typeof creditCardBills>>),
    // A bill or recharge: the Bills page's connections, and which one the
    // payee and the amount point at.
    type === "EXPENSE" && !fund && a.amount != null
      ? billFormView(actor, { counterparty: a.counterparty, amount: Number(a.amount) })
      : null,
    // A medical expense: the hospitals and visits a bill can be filed
    // under, as the transaction dialog offers them.
    canSeeMedical
      ? prisma.hospital.findMany({
          where: { workspaceId: actor.workspaceId },
          orderBy: { name: "asc" },
          select: { id: true, name: true, kind: true },
        })
      : [],
    canSeeMedical
      ? prisma.medicalRecord.findMany({
          where: { workspaceId: actor.workspaceId },
          orderBy: { occurredAt: "desc" },
          take: 300,
          select: { id: true, kind: true, purpose: true, hospitalId: true, patientContactId: true, occurredAt: true, dischargedAt: true },
        })
      : [],
  ]);
  // The hospital the payee names ("APOLLO HOSPITALS ENTERPRISE" → Apollo
  // Hospitals, Chennai): a medical bill, filed there unless changed.
  const namedHospital = canSeeMedical ? hospitals.find((h) => payeeNamesHospital(a.counterparty, h.name)) ?? null : null;
  if (namedHospital && !prefill.categoryId) {
    const want = namedHospital.kind === "LAB" ? "diagnostic / lab" : namedHospital.kind === "PHARMACY" ? "medicines / pharmacy" : "hospital";
    const cat = categories.find((c) => c.name.toLowerCase() === want) ?? categories.find((c) => c.name.toLowerCase() === "hospital");
    if (cat) {
      prefill.categoryId = cat.id;
      prefill.note = `A visit at ${namedHospital.name}, going by the payee`;
    }
  }
  const medical = canSeeMedical
    ? {
        hospitals,
        records: medicalRecords.map((r) => ({
          id: r.id,
          kind: r.kind,
          purpose: r.purpose,
          hospitalId: r.hospitalId,
          patientContactId: r.patientContactId,
          occurredAt: r.occurredAt.toISOString().slice(0, 10),
          dischargedAt: r.dischargedAt?.toISOString().slice(0, 10) ?? null,
        })),
        canAdd: checkRoutePermission(actor.session, "medical", "write").allowed,
        suggestedHospitalId: namedHospital?.id ?? null,
      }
    : null;
  // A bill or recharge when the payee names one of the Bills page's
  // connections — ahead of the payment rail's own hint ("BILLDESK TNEB"
  // would read as a card bill) — or reads like a bill and the amount is a
  // connection's unpaid bill or usual recharge. The amount alone is a guess.
  const billFirst = !!utility?.suggested && utility.confident;
  const billLikely = !!utility?.suggested && insight.hint === "bill";
  const defaultKind = fund
    ? "invest"
    : billFirst
      ? "bill"
      : insight.hint === "card" && type === "EXPENSE" && !a.cardId
        ? "card"
        : transferLike
          ? "transfer"
          : billLikely
            ? "bill"
            : known(lastContact) || byName
              ? "contact"
              : "expense";
  return {
    record: {
      defaultKind,
      suggestedTarget: pairAccount ? `account:${pairAccount}` : (hintTarget?.key ?? null),
      cards: funding.cards
        .filter((c) => c.kind === "CREDIT" && c.accountId)
        .map((c) => ({
          id: c.id,
          label: `${c.name}${c.last4 ? ` ••${c.last4}` : ""}`,
          /** Everything owed on the card, billed or not. */
          due: funding.cardDue[c.id] ?? 0,
          /** The bill the payment goes against (the card page's amount due). */
          bill: bills[c.id] ?? null,
        })),
      canCardPay,
      /** A bill or recharge: the connections it can pay (null when Bills is off-limits or empty). */
      bills: utility,
      suggestedContact,
      /** A Coin allotment: what was bought, and where it can go. */
      invest,
      /** Any other debit: the holdings it can be recorded as buying into. */
      buy: buyHoldings
        ? {
            holdings: buyHoldings.map((h) => ({
              id: h.id,
              name: h.name,
              kind: h.kind,
              symbol: h.symbol,
              units: h.units,
              wallet: h.walletId ? { id: h.walletId, name: h.walletName ?? "Brokerage wallet" } : null,
            })),
          }
        : null,
      pair:
        !fund && insight.pair?.kind === "transfer"
          ? {
              id: insight.pair.alert.id,
              amount: Number(insight.pair.alert.amount),
              label: `${insight.pair.alert.direction === "CREDIT" ? "+" : "−"}${inr(Number(insight.pair.alert.amount))} ${
                insight.pair.alert.direction === "CREDIT" ? "into" : "from"
              } ${insight.pair.alert.account?.name ?? insight.pair.alert.sourceLabel}`,
              accountKey: insight.pair.alert.accountId ? `account:${insight.pair.alert.accountId}` : null,
            }
          : null,
    },
    alert: {
      id: a.id,
      status: a.status,
      note: a.note,
      type,
      direction: a.direction,
      isRefund: a.isRefund,
      amount: a.amount == null ? null : Number(a.amount),
      /** YYYY-MM-DD — the day the record will carry unless the form changes it. */
      date: alertDate(a).toISOString().slice(0, 10),
      counterparty: a.counterparty,
      channel: a.channel,
      sourceLabel: a.bank
        ? describeSource({ bank: a.bank as BankCode, instrument: a.instrument as Instrument, last4: a.last4 })
        : a.sender,
      source,
      /** Why the account picked for this alert can't be used as it is. */
      sourceNote: unlinkedCard ? `${card!.name}${card!.last4 ? ` ••${card!.last4}` : ""} ${UNLINKED_DEBIT_CARD}` : null,
      recorded: a.transaction
        ? {
            description: a.transaction.description,
            category: a.transaction.category
              ? categoryLabel({ id: "", name: a.transaction.category.name, parentName: a.transaction.category.parent?.name ?? null })
              : null,
          }
        : null,
    },
    prefill,
    /** Accounts and cards with what's on them — the app's own pickers' data. */
    funding: { accounts: funding.accounts, cards: funding.cards, order: funding.order },
    categories: categories.map((c) => ({
      id: c.id,
      name: c.name,
      parentCategoryId: c.parentCategoryId,
      group: c.group,
      isDefault: c.isDefault,
    })),
    contacts,
    vehicles: vehicleRows,
    medical,
  };
}

/** Words that say what a hospital is, not which: "Apollo Hospitals" is named by "APOLLO", not by "HOSPITALS". */
const HOSPITAL_GENERIC = new Set([
  "hospital", "hospitals", "clinic", "clinics", "care", "health", "healthcare", "centre", "center", "medical", "medicals",
  "nursing", "home", "the", "and", "ltd", "limited", "pvt", "private", "lab", "labs", "diagnostics", "diagnostic", "pharmacy",
  "multi", "speciality", "specialty", "super", "institute", "sciences", "trust", "enterprise", "enterprises",
]);

/** Whether the payee's name is this hospital's: a distinctive word of the hospital's name appears whole in the payee. */
export function payeeNamesHospital(counterparty: string | null, hospitalName: string): boolean {
  const party = ` ${norm(counterparty ?? "")} `;
  if (party.trim() === "") return false;
  const words = norm(hospitalName)
    .split(" ")
    .filter((w) => w.length >= 4 && !HOSPITAL_GENERIC.has(w));
  return words.length > 0 && words.some((w) => party.includes(` ${w} `));
}

export type FormSubmit =
  | { action: "skip" }
  | {
      action: "record";
      source: string;
      /**
       * What it is: a plain expense / income (default), money moved to or
       * from another of the user's accounts, a credit card bill, or money
       * sent to or received from a contact.
       */
      kind?: "expense" | "transfer" | "card" | "contact" | "invest" | "bill";
      /** Contact: who the money went to or came from. */
      contactId?: string;
      /**
       * Contact: what the money is. `owed` — a debit they'll pay back, or a
       * credit the user will; `settle` — it pays down what's already owed
       * that way; `none` — nothing owed either way.
       */
      purpose?: "owed" | "settle" | "none";
      /** Settle: what the part beyond what was owed is. */
      leftover?: "OBLIGATION" | "GIFT" | "ADVANCE";
      /** Coin allotment: the holding it goes into, or "new". */
      investmentId?: string;
      /**
       * A purchase into a new holding: what it is (a stock picked from the
       * list, or a fund by its AMFI scheme), its name, and the brokerage
       * wallet holding it.
       */
      newHolding?: {
        kind: "MUTUAL_FUND" | "SIP" | "STOCK";
        name: string;
        walletId: string | null;
        schemeCode?: string | null;
        symbol?: string | null;
        exchange?: string | null;
      };
      /** A bank debit bought from a wallet: what the buy cost (the rest of the top-up stays in the wallet). */
      cost?: number;
      /** A purchase: units bought and the price (a fund's NAV), as edited. */
      units?: number;
      price?: number;
      /** Transfer: the account on the other side ("account:<id>"). */
      other?: string;
      /** Card payment: the credit card paid. */
      cardId?: string;
      /**
       * Card payment: points / cashback that paid part of the bill. The
       * bank's debit stays the alert's amount; the card is credited both.
       */
      reward?: number;
      /**
       * A bill or recharge: the connection; for a postpaid one the unpaid
       * bill it pays ("new" adds the bill, dated `billDate`) and whether the
       * advance pays what the debit didn't; for a prepaid one the plan's
       * validity and whether it adds onto what's left.
       */
      bill?: {
        providerId: string;
        billId?: string;
        billDate?: string;
        useAdvance?: boolean;
        validityDays?: number;
        extendFromCurrent?: boolean;
        /** An electricity bill's meter readings (import, and export on a solar net meter). */
        readings?: {
          previousReading?: number | null;
          currentReading?: number | null;
          exportPreviousReading?: number | null;
          exportCurrentReading?: number | null;
        };
      };
      /** The paired alert on the other side, closed with this one. */
      closePairId?: string;
      /** Edited in the form; the alert's own amount and date when left out. */
      amount?: number;
      date?: string;
      categoryId: string | null;
      /** A vehicle expense: the vehicle, and for fuel the fill. */
      vehicleId?: string;
      fuelQuantity?: number;
      fuelOdometer?: number;
      /**
       * A medical expense: the visit the bill is filed under — one on record
       * (`recordId`), or a new one (`new`) for a patient at a hospital picked
       * or named; `stage` for a hospitalization's pre / during / post.
       */
      medical?: {
        recordId?: string;
        stage?: HospitalizationStage;
        new?: {
          patientContactId: string;
          hospitalId?: string;
          hospitalName?: string;
          hospitalKind?: "HOSPITAL" | "CLINIC" | "LAB" | "PHARMACY" | "OTHER";
          kind: MedicalRecordKind;
          purpose: string;
          date: string;
        };
      };
      description: string;
      splits: Array<{ contactId: string; amount: number; isRecoverable: boolean }>;
      recordAnyway?: boolean;
    };

/** The form's fund and stock pickers: AMFI's schemes, or stocks and ETFs. */
export async function formSearch(conn: Conn, kind: "fund" | "stock", q: string) {
  const actor = await loadActor(conn);
  if (!actor) throw new FormError("You can no longer record transactions in this workspace.", 403);
  if (!checkRoutePermission(actor.session, "investments", "read").allowed) {
    throw new FormError("You don't have access to investments in this workspace.", 403);
  }
  if (kind === "stock") return searchStocks(q.slice(0, 60));
  try {
    return await searchFunds(q.slice(0, 80));
  } catch (e) {
    console.warn("[bank-alerts] fund search failed", e);
    throw new FormError("Couldn't load the AMFI fund list — type the name instead.");
  }
}

/** Save from the form: same checks and the same write as a text reply. */
export async function formSubmit(conn: Conn, alertId: string, body: FormSubmit): Promise<{ status: string; message: string }> {
  const actor = await loadActor(conn);
  if (!actor) throw new FormError("You can no longer record transactions in this workspace.", 403);
  const alert = await prisma.bankAlert.findUnique({ where: { id: alertId } });
  if (!alert || alert.connectionId !== conn.id) throw new FormError("Alert not found.", 404);

  if (body.action === "skip") {
    if (!(await skipAlert(alertId, conn.id))) throw new FormError("This alert has already been handled.", 409);
    return { status: "SKIPPED", message: "Skipped" };
  }

  // The dropdown may have picked (or changed) the account: remember it for
  // this source, exactly as tapping a button on the alert would.
  const current = alert.cardId ? `card:${alert.cardId}` : alert.accountId ? `account:${alert.accountId}` : null;
  if (alert.status === BankAlertStatus.PENDING || alert.status === BankAlertStatus.DUPLICATE) {
    if (body.source !== current) {
      const r = await applySource(conn, actor, alertId, body.source);
      if ("error" in r) throw new FormError(r.error);
    }
    if (body.recordAnyway) {
      await prisma.bankAlert.updateMany({
        where: { id: alertId, status: BankAlertStatus.DUPLICATE },
        data: { status: BankAlertStatus.PENDING, note: null },
      });
    }
  }
  const fresh = await prisma.bankAlert.findUnique({ where: { id: alertId }, select: { status: true, note: true } });
  if (fresh?.status === BankAlertStatus.DUPLICATE) {
    throw new FormError(`${fresh.note ?? "This looks already recorded"} — tick “Record anyway” if it's a different one.`, 409);
  }

  let prep: Prepared;
  try {
    prep = await prepareRecord(conn, alertId);
  } catch (e) {
    if (e instanceof ReplyError) throw new FormError(e.plain ?? e.message, 409);
    throw e;
  }
  // The form shows the bank's amount and date to edit, as the dialog would;
  // the alert itself keeps what the bank said.
  if (body.amount != null) prep = { ...prep, amount: Math.round(body.amount * 100) / 100 };
  if (!(prep.amount > 0)) throw new FormError("Enter an amount more than ₹0.");
  let date: Date | undefined;
  if (body.date) {
    date = ymdToDate(body.date);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== body.date) {
      throw new FormError("Pick a valid date.");
    }
  }
  if (body.kind === "transfer" || body.kind === "card") {
    return recordTransfer(conn, prep, body, date);
  }
  if (body.kind === "contact") {
    return recordContact(conn, prep, body, date);
  }
  if (fundDetails(prep.alert.details)) {
    return recordFundBuy(conn, prep, body, date);
  }
  if (body.kind === "bill") {
    return recordBill(conn, prep, body, date);
  }
  if (body.kind === "invest") {
    return recordDebitBuy(conn, prep, body, date);
  }

  let category: CategoryRow | null = null;
  const allCategories = await categoriesFor(actor, prep.type);
  if (body.categoryId) {
    category = allCategories.find((c) => c.id === body.categoryId) ?? null;
    if (!category) throw new FormError("That category isn't available.");
  }
  try {
    assertCategoryAllowed(prep, category);
  } catch (e) {
    throw new FormError((e as Error).message);
  }

  // A vehicle expense carries its vehicle, as the transaction dialog's
  // picker does; a fuel fill also its quantity and odometer for mileage.
  let vehicle: VehicleTag | null = null;
  if (body.vehicleId) {
    if (prep.type !== "EXPENSE" || !inVehicleCategoryTree(category ?? undefined, allCategories)) {
      throw new FormError("A vehicle goes on a vehicle expense — pick a category under Vehicle, or clear the vehicle.");
    }
    const v = await prisma.vehicle.findUnique({
      where: { id: body.vehicleId },
      select: { id: true, name: true, workspaceId: true, fuelType: true },
    });
    if (!v || v.workspaceId !== actor.workspaceId) throw new FormError("That vehicle isn't in this workspace.");
    const fuel = category!.name.toLowerCase() === "fuel";
    vehicle = {
      id: v.id,
      name: v.name,
      fuelQuantity: fuel && body.fuelQuantity != null ? body.fuelQuantity : null,
      fuelUnit: fuelUnitFor(v.fuelType),
      fuelOdometer: fuel && body.fuelOdometer != null ? body.fuelOdometer : null,
    };
  }

  // A medical expense is filed under a patient's visit at a hospital — one
  // on record, or one added here with the hospital named if it's new.
  let medical: MedicalTag | null = null;
  if (body.medical?.recordId || body.medical?.new) {
    if (prep.type !== "EXPENSE" || !inMedicalCategoryTree(category ?? undefined, allCategories)) {
      throw new FormError("A visit goes on a medical expense — pick a category under Medical, or clear the patient.");
    }
    const m = body.medical;
    if (!checkRoutePermission(actor.session, "medical", m.new ? "write" : "read").allowed) {
      throw new FormError("You don't have access to medical records in this workspace.", 403);
    }
    let record: { id: string; kind: MedicalRecordKind; purpose: string; patientName: string; hospitalName: string };
    if (m.new) {
      const patient = await prisma.contact.findUnique({
        where: { id: m.new.patientContactId },
        select: { id: true, name: true, workspaceId: true, active: true },
      });
      if (!patient || patient.workspaceId !== actor.workspaceId || !patient.active) throw new FormError("That patient isn't in this workspace.");
      const visitDay = ymdToDate(m.new.date);
      if (Number.isNaN(visitDay.getTime()) || visitDay.toISOString().slice(0, 10) !== m.new.date) throw new FormError("Pick a valid visit date.");
      let hospital: { id: string; name: string };
      if (m.new.hospitalId) {
        const h = await prisma.hospital.findUnique({ where: { id: m.new.hospitalId }, select: { id: true, name: true, workspaceId: true } });
        if (!h || h.workspaceId !== actor.workspaceId) throw new FormError("That hospital isn't in this workspace.");
        hospital = h;
      } else if (m.new.hospitalName?.trim()) {
        hospital = await findOrCreateHospital(prisma, actor.workspaceId, { name: m.new.hospitalName, kind: m.new.hospitalKind ?? null });
      } else {
        throw new FormError("Pick the hospital, or name a new one.");
      }
      const created = await prisma.medicalRecord.create({
        data: {
          workspaceId: actor.workspaceId,
          patientContactId: patient.id,
          hospitalId: hospital.id,
          kind: m.new.kind,
          purpose: m.new.purpose.trim(),
          occurredAt: visitDay,
        },
        select: { id: true, kind: true, purpose: true },
      });
      record = { ...created, patientName: patient.name, hospitalName: hospital.name };
    } else {
      const r = await prisma.medicalRecord.findUnique({
        where: { id: m.recordId! },
        select: {
          id: true,
          kind: true,
          purpose: true,
          workspaceId: true,
          patientContact: { select: { name: true } },
          hospital: { select: { name: true } },
        },
      });
      if (!r || r.workspaceId !== actor.workspaceId) throw new FormError("That visit isn't in this workspace.");
      record = { id: r.id, kind: r.kind, purpose: r.purpose, patientName: r.patientContact.name, hospitalName: r.hospital.name };
    }
    medical = {
      recordId: record.id,
      stage: record.kind === "HOSPITALIZATION" ? (m.stage ?? "DURING") : null,
      label: `${record.patientName} · ${record.purpose} @ ${record.hospitalName}`,
    };
  }

  const splits = prep.type === "EXPENSE" ? body.splits.filter((s) => s.amount > 0) : [];
  if (prep.type === "INCOME" && body.splits.length) throw new FormError("Members can only be split on a debit.");
  if (splits.length) {
    const ids = splits.map((s) => s.contactId);
    if (new Set(ids).size !== ids.length) throw new FormError("A contact is listed twice.");
    const found = await prisma.contact.count({ where: { id: { in: ids }, workspaceId: actor.workspaceId, active: true } });
    if (found !== ids.length) throw new FormError("Unknown contact in the split.");
    const sum = splits.reduce((a, x) => a + x.amount, 0);
    if (sum > prep.amount + 0.005) throw new FormError(`The split comes to ${inr(sum)}, more than the ${inr(prep.amount)} spent.`);
  }

  const description =
    body.description.trim() || readablePayee(prep.alert.counterparty) || category?.name || prep.alert.counterparty || "Bank alert";
  const input = {
    category,
    description,
    splits: splits.map((s) => ({ contactId: s.contactId, amount: Math.round(s.amount * 100) / 100, isRecoverable: s.isRecoverable })),
    suggestions: [],
    date,
    vehicle,
    medical,
  };
  try {
    await writeRecord(prep, input);
  } catch (e) {
    if (e instanceof ReplyError) throw new FormError(e.plain ?? e.message, 409);
    throw e;
  }
  const html = await confirmationHtml(prep, input);
  if (conn.telegramChatId) {
    await tg
      .sendMessage(conn.telegramChatId, html, { replyTo: prep.alert.telegramMessageId ?? undefined })
      .catch((e) => console.warn("[bank-alerts] confirmation failed", e));
  }
  return { status: "RECORDED", message: "Recorded" };
}

// ── skip / source / category actions (shared by Telegram and the app) ───

export async function skipAlert(
  alertId: string,
  connectionId: string,
  reason: SkipReason | null = null,
): Promise<boolean> {
  const r = await prisma.bankAlert.updateMany({
    where: {
      id: alertId,
      connectionId,
      status: { in: [BankAlertStatus.PENDING, BankAlertStatus.DUPLICATE, BankAlertStatus.UNPARSED] },
    },
    data: { status: BankAlertStatus.SKIPPED, skipReason: reason, resolvedAt: new Date() },
  });
  if (r.count === 1) await pushAlert(alertId).catch((e) => console.warn("[bank-alerts] refresh failed", e));
  return r.count === 1;
}

export async function resendAlert(alertId: string): Promise<void> {
  await pushAlert(alertId, { forceNew: true });
}

/**
 * Point an alert at an account or card ("account:<id>" / "card:<id>"),
 * remember it for the alert's source, re-check for duplicates, and apply
 * the answer to other alerts from the same source that are still waiting.
 */
async function applySource(
  conn: { id: string },
  actor: Actor,
  alertId: string,
  key: string,
): Promise<{ ok: true } | { error: string }> {
  const alert = await prisma.bankAlert.findUnique({ where: { id: alertId } });
  if (!alert || alert.connectionId !== conn.id) return { error: "Alert not found." };
  if (alert.status !== BankAlertStatus.PENDING && alert.status !== BankAlertStatus.DUPLICATE) {
    return { error: "Already handled." };
  }
  let target: { accountId: string | null; cardId: string | null };
  if (key.startsWith("card:")) {
    const card = await prisma.card.findUnique({
      where: { id: key.slice(5) },
      select: {
        id: true,
        name: true,
        last4: true,
        kind: true,
        workspaceId: true,
        accountId: true,
        parentAccountId: true,
        active: true,
        ownerUserId: true,
        sharedWithUserIds: true,
      },
    });
    if (!card || !card.active || card.workspaceId !== actor.workspaceId || !canAccessRecord(actor.session, card)) {
      return { error: "Card not found." };
    }
    const post = cardPostingAccount(card);
    if (!post) return { error: `${card.name}${card.last4 ? ` ••${card.last4}` : ""} ${UNLINKED_DEBIT_CARD}` };
    target = { cardId: card.id, accountId: post };
    if (alert.sourceKey) await rememberSource(conn.id, alert.sourceKey, { cardId: card.id });
  } else if (key.startsWith("account:")) {
    const account = await prisma.account.findUnique({
      where: { id: key.slice(8) },
      select: { id: true, workspaceId: true, kind: true, active: true, ownerUserId: true, sharedWithUserIds: true },
    });
    // A brokerage wallet pays only for the funds held in it — a Coin
    // allotment's, never a bank alert's — and isn't remembered as the
    // account later Coin purchases come from.
    const wallet = account?.kind === "BROKERAGE";
    if (
      !account ||
      !account.active ||
      (wallet && !fundDetails(alert.details)) ||
      account.workspaceId !== actor.workspaceId ||
      !canAccessRecord(actor.session, account)
    ) {
      return { error: "Account not found." };
    }
    target = { accountId: account.id, cardId: null };
    if (alert.sourceKey && !wallet) await rememberSource(conn.id, alert.sourceKey, { accountId: account.id });
  } else {
    return { error: "Pick an account or card." };
  }

  const pending = await prisma.bankAlert.findMany({
    where: {
      connectionId: conn.id,
      OR: [
        { id: alert.id },
        ...(alert.sourceKey && !(target.accountId && (await isWallet(target.accountId)))
          ? [{ sourceKey: alert.sourceKey, status: BankAlertStatus.PENDING, accountId: null, cardId: null }]
          : []),
      ],
    },
    select: { id: true, amount: true, direction: true, occurredOn: true, receivedAt: true, details: true },
  });
  for (const s of pending) {
    const fund = fundDetails(s.details);
    const dup = fund
      ? await fundDuplicate(actor.workspaceId, fund.holdingId, fund, s.occurredOn ?? s.receivedAt)
      : await findDuplicate(actor.workspaceId, target, {
          amount: Number(s.amount),
          direction: s.direction!,
          occurredOn: s.occurredOn?.toISOString().slice(0, 10) ?? null,
        } as ParsedTransaction);
    await prisma.bankAlert.update({
      where: { id: s.id },
      data: {
        ...target,
        sourceOptions: [],
        ...(dup ? { status: BankAlertStatus.DUPLICATE, note: dup } : { status: BankAlertStatus.PENDING, note: null }),
      },
    });
    await pushAlert(s.id).catch((e) => console.warn("[bank-alerts] refresh failed", e));
  }
  return { ok: true };
}

async function isWallet(accountId: string): Promise<boolean> {
  const a = await prisma.account.findUnique({ where: { id: accountId }, select: { kind: true } });
  return a?.kind === "BROKERAGE";
}

async function pickSource(
  conn: { id: string; userId: string; workspaceId: string },
  alertId: string,
  index: number,
): Promise<string> {
  const actor = await loadActor(conn);
  if (!actor) return "You can no longer record transactions here.";
  const alert = await prisma.bankAlert.findUnique({ where: { id: alertId }, select: { connectionId: true, status: true, sourceOptions: true } });
  if (!alert || alert.connectionId !== conn.id || alert.status !== BankAlertStatus.PENDING) return "Already handled.";
  const key = alert.sourceOptions[index];
  if (!key) return "That option is gone — send /pending to refresh.";
  const r = await applySource(conn, actor, alertId, key);
  return "error" in r ? r.error : "Saved — alerts from this source will use it from now on.";
}

async function setCategory(
  conn: { id: string; userId: string; workspaceId: string },
  alertId: string,
  index: number,
): Promise<string> {
  const actor = await loadActor(conn);
  if (!actor) return "You can no longer edit transactions here.";
  const alert = await prisma.bankAlert.findUnique({
    where: { id: alertId },
    include: {
      transaction: {
        select: { id: true, date: true, accountId: true, workspaceId: true, type: true, kind: true, loanId: true, userId: true },
      },
    },
  });
  if (!alert || alert.connectionId !== conn.id || !alert.transaction) return "Nothing to update.";
  const categoryId = alert.categoryOptions[index];
  if (!categoryId) return "That option is gone.";
  const txn = alert.transaction;
  if (actor.ownOnly && txn.userId !== actor.userId) return "You can only edit your own transactions.";
  const lock = await checkTransactionEditAllowed({ transaction: txn, role: actor.role, force: false });
  if (!lock.ok) return lock.message.slice(0, 190);
  const type = txn.type === "INCOME" ? "INCOME" : "EXPENSE";
  const category = (await categoriesFor(actor, type)).find((c) => c.id === categoryId);
  if (!category) return "That category is no longer available.";
  await prisma.transaction.update({
    where: { id: txn.id },
    data: {
      categoryId,
      editedByUserId: actor.userId,
      editedAt: new Date(),
      ...(type === "EXPENSE" && category.name.toLowerCase() === "gold/jewellery" ? { goldForm: "ORNAMENT" } : {}),
    },
  });
  await prisma.bankAlert.update({ where: { id: alert.id }, data: { categoryOptions: [] } });
  await pushAlert(alert.id).catch(() => {});
  return `Category set to ${categoryLabel(category)}`;
}

// ── Telegram webhook ─────────────────────────────────────────────────────

async function linkChat(chat: tg.TgChat, code: string): Promise<string> {
  if (chat.type !== "private") return "Link the bot from a private chat, not a group.";
  const conn = await prisma.bankAlertConnection.findUnique({ where: { linkCode: code.toUpperCase() } });
  if (!conn || !conn.linkCodeExpiresAt || conn.linkCodeExpiresAt < new Date()) {
    return "That link has expired. Open Kalanjiyam → Settings → Bank alerts and connect again.";
  }
  const chatId = String(chat.id);
  await prisma.$transaction([
    // A chat answers for one connection: unlink it anywhere else first.
    prisma.bankAlertConnection.updateMany({
      where: { telegramChatId: chatId, id: { not: conn.id } },
      data: { telegramChatId: null, telegramUsername: null },
    }),
    prisma.bankAlertConnection.update({
      where: { id: conn.id },
      data: {
        telegramChatId: chatId,
        telegramUsername: chat.username ?? chat.first_name ?? null,
        linkCode: null,
        linkCodeExpiresAt: null,
      },
    }),
  ]);
  const ws = await prisma.workspace.findUnique({ where: { id: conn.workspaceId }, select: { name: true } });
  return `✅ Connected to <b>${esc(ws?.name ?? "your workspace")}</b>. Bank alerts will arrive here.\n\n${REPLY_HELP}`;
}

async function listPending(conn: { id: string; telegramChatId: string | null }) {
  const pending = await prisma.bankAlert.findMany({
    where: { connectionId: conn.id, status: BankAlertStatus.PENDING },
    orderBy: { receivedAt: "asc" },
    take: 10,
    select: { id: true },
  });
  if (!conn.telegramChatId) return;
  if (pending.length === 0) {
    await tg.sendMessage(conn.telegramChatId, "Nothing pending 🎉");
    return;
  }
  const total = await prisma.bankAlert.count({ where: { connectionId: conn.id, status: BankAlertStatus.PENDING } });
  await tg.sendMessage(
    conn.telegramChatId,
    `${total} alert${total === 1 ? "" : "s"} waiting${total > pending.length ? ` — the oldest ${pending.length} below` : ""}. Reply to each one.`,
  );
  for (const p of pending) await pushAlert(p.id, { forceNew: true });
}

export async function handleTelegramUpdate(update: tg.TgUpdate): Promise<void> {
  if (update.callback_query) return handleCallback(update.callback_query);
  const msg = update.message;
  if (!msg?.text) return;
  const chatId = String(msg.chat.id);
  const text = msg.text.trim();

  const start = text.match(/^\/start(?:@\w+)?(?:\s+(\S+))?/);
  if (start) {
    const reply = start[1] ? await linkChat(msg.chat, start[1]) : "Open Kalanjiyam → Settings → Bank alerts and tap Connect Telegram.";
    await tg.sendMessage(chatId, reply);
    return;
  }

  const conn = await prisma.bankAlertConnection.findUnique({ where: { telegramChatId: chatId } });
  if (!conn) {
    await tg.sendMessage(chatId, "This chat isn't linked. Open Kalanjiyam → Settings → Bank alerts and tap Connect Telegram.");
    return;
  }
  if (/^\/help/.test(text)) {
    await tg.sendMessage(chatId, REPLY_HELP);
    return;
  }
  if (/^\/pending/.test(text)) {
    await listPending(conn);
    return;
  }
  if (text.startsWith("/")) {
    await tg.sendMessage(chatId, REPLY_HELP);
    return;
  }

  // Which alert is this about? The one replied to — or, when exactly one is
  // waiting, that one.
  let alertId: string | null = null;
  if (msg.reply_to_message) {
    const a = await prisma.bankAlert.findFirst({
      where: { connectionId: conn.id, telegramMessageId: msg.reply_to_message.message_id },
      select: { id: true },
    });
    alertId = a?.id ?? null;
    if (!alertId) {
      await tg.sendMessage(chatId, "That message isn't a bank alert. Reply to the alert itself.", { replyTo: msg.message_id });
      return;
    }
  } else {
    const pending = await prisma.bankAlert.findMany({
      where: { connectionId: conn.id, status: BankAlertStatus.PENDING },
      select: { id: true },
      take: 2,
    });
    if (pending.length === 1) alertId = pending[0].id;
    else {
      await tg.sendMessage(
        chatId,
        pending.length === 0
          ? "No alert is waiting. Send /help for how replies work."
          : "Several alerts are waiting — swipe to reply to the one you mean (or send /pending).",
        { replyTo: msg.message_id },
      );
      return;
    }
  }

  const parsed = parseReply(text);
  try {
    if (parsed.kind === "ERROR") throw new ReplyError(esc(parsed.message));
    if (parsed.kind === "SKIP") {
      const ok = await skipAlert(alertId, conn.id);
      await tg.sendMessage(chatId, ok ? "⏭ Skipped" : "That alert has already been handled.", { replyTo: msg.message_id });
      return;
    }
    const out = await recordFromReply(conn, alertId, parsed);
    await tg.sendMessage(chatId, out.html, { replyTo: msg.message_id, keyboard: out.keyboard });
  } catch (e) {
    if (e instanceof ReplyError) {
      await tg.sendMessage(chatId, `⚠️ ${e.message}\n\nNothing was recorded — reply to the alert again.`, {
        replyTo: msg.message_id,
      });
      return;
    }
    throw e;
  }
}

async function handleCallback(cq: tg.TgCallbackQuery): Promise<void> {
  const chatId = cq.message ? String(cq.message.chat.id) : null;
  const conn = chatId ? await prisma.bankAlertConnection.findUnique({ where: { telegramChatId: chatId } }) : null;
  const m = cq.data?.match(/^(sk|src|cat|rec|ok):([0-9a-f-]{36})(?::(\d{1,2}))?$/);
  if (!conn || !m) {
    await tg.answerCallback(cq.id, "Not available");
    return;
  }
  const [, action, alertId, idx] = m;
  const alert = await prisma.bankAlert.findUnique({ where: { id: alertId }, select: { connectionId: true, status: true } });
  if (!alert || alert.connectionId !== conn.id) {
    await tg.answerCallback(cq.id, "Not found");
    return;
  }
  let toast = "";
  if (action === "sk") toast = (await skipAlert(alertId, conn.id)) ? "Skipped" : "Already handled";
  else if (action === "src") toast = await pickSource(conn, alertId, Number(idx));
  else if (action === "cat") {
    toast = await setCategory(conn, alertId, Number(idx));
    // Drop the suggestion buttons from the confirmation message they sat on.
    if (cq.message && chatId) {
      await tg.editMessage(chatId, cq.message.message_id, `🏷 ${esc(toast)}`).catch(() => {});
    }
  } else if (action === "rec") {
    const r = await prisma.bankAlert.updateMany({
      where: { id: alertId, status: BankAlertStatus.DUPLICATE },
      data: { status: BankAlertStatus.PENDING, note: null },
    });
    toast = r.count ? "OK — now reply with the details" : "Already handled";
    if (r.count) await pushAlert(alertId);
  } else if (action === "ok") {
    // "Yes, it's recorded": link it to the entry that made it a duplicate.
    const r = await markAlreadyRecorded(conn, alertId, "auto");
    toast = "error" in r ? r.error : r.linked ? "Linked to the existing entry" : "Marked as already recorded";
  }
  await tg.answerCallback(cq.id, toast.slice(0, 190));
}

// ── beyond expenses: transfers and card bill payments ───────────────────

const OPEN_STATUSES: BankAlertStatus[] = [BankAlertStatus.PENDING, BankAlertStatus.DUPLICATE, BankAlertStatus.UNPARSED];

const insightSelect = {
  id: true,
  status: true,
  direction: true,
  amount: true,
  accountId: true,
  cardId: true,
  counterparty: true,
  receivedAt: true,
  bank: true,
  instrument: true,
  last4: true,
  sender: true,
  account: { select: { name: true } },
} satisfies Prisma.BankAlertSelect;

type InsightRow = Prisma.BankAlertGetPayload<{ select: typeof insightSelect }>;

export function toInsight(r: Pick<InsightRow, "id" | "direction" | "amount" | "accountId" | "cardId" | "counterparty" | "receivedAt">): InsightAlert {
  return {
    id: r.id,
    direction: r.direction,
    amount: r.amount == null ? null : Number(r.amount),
    accountId: r.accountId,
    cardId: r.cardId,
    counterparty: r.counterparty,
    at: r.receivedAt,
  };
}

export function sourceLabelOf(r: { bank: string | null; instrument: string | null; last4: string | null; sender: string }): string {
  if (!r.bank) return r.sender;
  // An email no rule could read names its bank, not an account or card.
  if (!r.instrument) return `${senderLabel(r.bank)} email`;
  return describeSource({ bank: r.bank as BankCode, instrument: r.instrument as Instrument, last4: r.last4 });
}

/** Words that tell a transfer to yourself, and your wallets' names, for hintFromPayee. */
export async function hintContext(actor: { userName: string; workspaceId: string }) {
  const wallets = await prisma.account.findMany({
    where: { workspaceId: actor.workspaceId, kind: "WALLET", active: true },
    select: { name: true },
  });
  return {
    ownNames: nameWords(actor.userName),
    walletNames: wallets.map((w) => walletPhrase(w.name)).filter((w) => w.length >= 3),
  };
}

/** The open alert this one pairs with, and what its payee suggests. */
async function alertInsight(
  conn: Conn,
  actor: Actor,
  a: Pick<InsightRow, "id" | "status" | "direction" | "amount" | "accountId" | "cardId" | "counterparty" | "receivedAt">,
): Promise<{
  hint: HintKind | null;
  walletMatch: string | null;
  pair: (Pair & { alert: InsightRow & { sourceLabel: string } }) | null;
}> {
  const ctx = await hintContext(actor);
  const hint = hintFromPayee(a, ctx);
  const party = ` ${norm(a.counterparty ?? "")} `;
  const walletMatch = hint === "wallet" ? (ctx.walletNames.find((w) => party.includes(` ${w} `)) ?? null) : null;
  const open = a.status === BankAlertStatus.PENDING || a.status === BankAlertStatus.DUPLICATE;
  if (!open || !a.direction || a.amount == null) return { hint, walletMatch, pair: null };
  const DAY = 86_400_000;
  const near = await prisma.bankAlert.findMany({
    where: {
      connectionId: conn.id,
      id: { not: a.id },
      status: { in: [BankAlertStatus.PENDING, BankAlertStatus.DUPLICATE] },
      amount: a.amount,
      receivedAt: { gte: new Date(a.receivedAt.getTime() - 3 * DAY), lte: new Date(a.receivedAt.getTime() + 3 * DAY) },
    },
    select: insightSelect,
  });
  const p = findPairs([toInsight(a), ...near.map(toInsight)]).get(a.id);
  const other = p ? near.find((n) => n.id === p.pairId) : undefined;
  return {
    hint,
    walletMatch,
    pair: p && other ? { ...p, alert: { ...other, sourceLabel: sourceLabelOf(other) } } : null,
  };
}

type RecordBody = Extract<FormSubmit, { action: "record" }>;

/**
 * Record an alert as money moved between the user's own accounts — a
 * transfer, or a credit card bill paid from a bank account — through the
 * same createTransfer the Transfers page uses. The alert links to its own
 * leg; a paired alert on the other account links to the other leg and
 * closes in the same database transaction.
 */
async function recordTransfer(
  conn: Conn,
  prep: Prepared,
  body: RecordBody,
  date: Date | undefined,
): Promise<{ status: string; message: string }> {
  const { actor, alert } = prep;
  if (!checkRoutePermission(actor.session, "transfers", "write").allowed) {
    throw new FormError("You don't have access to record transfers in this workspace.", 403);
  }
  const own = prep.accountId;
  if (!own) throw new FormError("Pick the account for this alert first.");
  const debit = alert.direction === "DEBIT";

  let other: string;
  let what = "transfer";
  let defaultNote: string | undefined;
  if (body.kind === "card") {
    if (!debit || alert.cardId) {
      throw new FormError("A card bill is paid from a bank account — record this one as a transfer or an expense.");
    }
    const card = await prisma.card.findUnique({
      where: { id: body.cardId ?? "" },
      select: {
        id: true,
        name: true,
        kind: true,
        active: true,
        workspaceId: true,
        accountId: true,
        ownerUserId: true,
        sharedWithUserIds: true,
      },
    });
    if (
      !card ||
      !card.active ||
      card.kind !== "CREDIT" ||
      !card.accountId ||
      card.workspaceId !== actor.workspaceId ||
      !canAccessRecord(actor.session, card)
    ) {
      throw new FormError("Pick the credit card you paid.");
    }
    other = card.accountId;
    what = "card bill payment";
    defaultNote = `${card.name} bill payment`;
  } else {
    const m = body.other?.match(/^account:([0-9a-f-]{36})$/);
    if (!m) throw new FormError(debit ? "Pick the account the money went to." : "Pick the account the money came from.");
    other = m[1];
  }
  if (other === own) throw new FormError("Pick a different account for the other side.");
  // The paying side has to hold the money — the rule the app's pickers
  // apply. (A brokerage wallet is checked by createTransfer itself.)
  const short = await shortfall(debit ? own : other, prep.amount);
  if (short) throw new FormError(short);

  // The paired alert closes only when it is the other side of this very transfer.
  let pairId: string | null = null;
  if (body.closePairId) {
    const p = await prisma.bankAlert.findUnique({
      where: { id: body.closePairId },
      select: { id: true, connectionId: true, status: true, direction: true, amount: true, accountId: true, cardId: true },
    });
    const fits =
      !!p &&
      p.connectionId === conn.id &&
      (p.status === BankAlertStatus.PENDING || p.status === BankAlertStatus.DUPLICATE) &&
      p.direction !== alert.direction &&
      Number(p.amount) === Number(alert.amount) &&
      p.accountId === other &&
      !p.cardId;
    if (!fits) {
      throw new FormError("The other alert isn't the other side of this transfer any more — untick it, or pick its account.", 409);
    }
    pairId = p!.id;
  }

  const reward = body.kind === "card" ? round2(body.reward ?? 0) : 0;
  const parsed = transferCreateSchema.safeParse({
    fromAccountId: debit ? own : other,
    toAccountId: debit ? other : own,
    amount: prep.amount,
    date: (date ?? alertDate(alert)).toISOString().slice(0, 10),
    notes: body.description.trim() || defaultNote,
    ...(reward > 0 ? { rewardAmount: reward } : {}),
  });
  if (!parsed.success) throw new FormError(parsed.error.issues[0]?.message ?? "That transfer isn't valid.");

  const now = new Date();
  try {
    await createTransfer(
      { workspaceId: actor.workspaceId, userId: actor.userId },
      actor.session,
      parsed.data,
      async (tx, r) => {
        const claimed = await tx.bankAlert.updateMany({
          where: { id: alert.id, status: BankAlertStatus.PENDING },
          data: {
            status: BankAlertStatus.RECORDED,
            transactionId: debit ? r.fromLegId : r.toLegId,
            resolvedAt: now,
            note: null,
          },
        });
        if (claimed.count !== 1) throw new ReplyError("This alert has already been handled.");
        if (pairId) {
          const c = await tx.bankAlert.updateMany({
            where: { id: pairId, status: { in: [BankAlertStatus.PENDING, BankAlertStatus.DUPLICATE] } },
            data: {
              status: BankAlertStatus.RECORDED,
              transactionId: debit ? r.toLegId : r.fromLegId,
              resolvedAt: now,
              note: null,
            },
          });
          if (c.count !== 1) throw new ReplyError("The other alert was handled meanwhile.");
        }
      },
    );
  } catch (e) {
    if (e instanceof ReplyError) throw new FormError(e.plain ?? e.message, 409);
    if (e instanceof TransferError || e instanceof BrokerageError) {
      throw new FormError(e.message, e.status === 403 ? 403 : e.status === 404 ? 404 : 400);
    }
    throw e;
  }

  for (const id of [alert.id, pairId]) {
    if (id) await pushAlert(id).catch((e) => console.warn("[bank-alerts] refresh failed", e));
  }
  const message = `Recorded as a ${what}${reward > 0 ? ` · ${inr(reward)} from points / cashback` : ""}${
    pairId ? " · both alerts closed" : ""
  }`;
  if (conn.telegramChatId) {
    await tg
      .sendMessage(conn.telegramChatId, `✅ ${esc(message)} · ${inr(prep.amount)}`, {
        replyTo: alert.telegramMessageId ?? undefined,
      })
      .catch((e) => console.warn("[bank-alerts] confirmation failed", e));
  }
  return { status: "RECORDED", message };
}

/**
 * Record a debit as a utility bill paid or a prepaid connection recharged —
 * what Pay and Recharge on the Bills page do, through the same writes:
 *
 *  - postpaid: the unpaid bill picked is marked paid with this transaction
 *    ("new" adds the bill first, for the amount paid). An estimated bill
 *    takes the amount paid as its real amount; when the debit is short of
 *    the bill the provider's advance can pay the rest.
 *  - prepaid: the plan's validity moves on by the days given (onto what's
 *    left, unless told otherwise) and its expiry reminder with it.
 *
 * The alert links to the transaction and closes in the same database
 * transaction.
 */
async function recordBill(
  conn: Conn,
  prep: Prepared,
  body: RecordBody,
  date: Date | undefined,
): Promise<{ status: string; message: string }> {
  const { actor, alert } = prep;
  if (prep.type !== "EXPENSE") throw new FormError("Only money going out pays a bill or a recharge.");
  if (!checkRoutePermission(actor.session, "bills", "write").allowed) {
    throw new FormError("You don't have access to Bills in this workspace.", 403);
  }
  const pick = body.bill;
  if (!pick?.providerId) throw new FormError("Pick the connection this paid.");
  const provider = await prisma.utilityProvider.findUnique({ where: { id: pick.providerId } });
  const { ownOnly } = checkRoutePermission(actor.session, "bills", "read");
  if (
    !provider ||
    provider.workspaceId !== actor.workspaceId ||
    provider.status !== "ACTIVE" ||
    (ownOnly && !canAccessRecord(actor.session, provider))
  ) {
    throw new FormError("Pick the connection this paid.");
  }
  const accountId = prep.accountId;
  if (!accountId) throw new FormError("Pick the account for this alert first.");
  const short = await shortfall(accountId, prep.amount);
  if (short) throw new FormError(short);

  const paidOn = date ?? alertDate(alert);
  const cardId = alert.cardId;
  const categoryId = await resolveUtilityCategoryId(actor.workspaceId, provider.kind);
  const description = body.description.trim() || null;
  const now = new Date();
  const claim = async (tx: Prisma.TransactionClient, transactionId: string) => {
    const claimed = await tx.bankAlert.updateMany({
      where: { id: alert.id, status: BankAlertStatus.PENDING },
      data: { status: BankAlertStatus.RECORDED, transactionId, resolvedAt: now, note: null },
    });
    if (claimed.count !== 1) throw new ReplyError("This alert has already been handled.");
  };

  let message: string;
  try {
    if (provider.prepaid) {
      if (!canModifyRecord(actor.session, provider)) {
        throw new FormError("Only the connection's owner or an admin can recharge it.", 403);
      }
      const days = pick.validityDays;
      if (!days || !Number.isInteger(days) || days < 1 || days > 3650) {
        throw new FormError("Enter how many days the plan is valid for.");
      }
      const validUntil = computeRechargeExpiry({
        paidOn,
        validityDays: days,
        currentValidUntil: provider.validUntil,
        extendFromCurrent: pick.extendFromCurrent ?? true,
      });
      await prisma.$transaction(async (tx) => {
        const r = await writeRecharge(tx, {
          workspaceId: actor.workspaceId,
          userId: actor.userId,
          provider,
          amount: prep.amount,
          validUntil,
          validityDays: days,
          paidOn,
          accountId,
          cardId,
          categoryId,
          description,
        });
        await claim(tx, r.transactionId);
      });
      message = `Recorded as a ${provider.providerName} recharge · valid till ${formatBillDate(validUntil)}`;
    } else {
      let advanceUsed = 0;
      let billNote = "";
      await prisma.$transaction(async (tx) => {
        let bill: { id: string; billDate: Date; dueDate: Date; periodFrom: Date | null; periodTo: Date | null };
        if (!pick.billId || pick.billId === "new") {
          // Not on the Bills page yet: add it for what was paid, as Add bill would.
          const billDate = pick.billDate ? ymdToDate(pick.billDate) : paidOn;
          if (Number.isNaN(billDate.getTime()) || (pick.billDate && billDate.toISOString().slice(0, 10) !== pick.billDate)) {
            throw new FormError("Pick a valid bill date.");
          }
          if (billDate > paidOn) throw new FormError("The bill date can't be after the day it was paid.");
          const dueDate = computeDueDate(billDate, provider);
          const period = derivedBillPeriod(billDate, provider.billingCycle);
          bill = await tx.utilityBill.create({
            data: {
              workspaceId: actor.workspaceId,
              providerId: provider.id,
              billDate,
              dueDate,
              periodFrom: period.from,
              periodTo: period.to,
              billAmount: prep.amount,
            },
          });
          await tx.investmentReminder.create({
            data: {
              workspaceId: actor.workspaceId,
              utilityBillId: bill.id,
              kind: ReminderKind.UTILITY_BILL_DUE,
              dueDate,
              amount: prep.amount,
            },
          });
          await anchorCursorToBill(tx, provider, billDate);
          billNote = "bill added and paid";
        } else {
          const found = await tx.utilityBill.findUnique({ where: { id: pick.billId } });
          if (!found || found.providerId !== provider.id) throw new FormError("Pick the bill this paid.");
          if (found.paidAt) throw new FormError("That bill is already paid — pick another, or add a new one.", 409);
          bill = found;
          const billAmount = Number(found.billAmount);
          if (found.estimated) {
            // A guessed amount: what was paid is the real bill.
            await tx.utilityBill.update({ where: { id: found.id }, data: { billAmount: prep.amount, estimated: false } });
            await tx.investmentReminder.updateMany({
              where: { utilityBillId: found.id, status: "UPCOMING" },
              data: { amount: prep.amount },
            });
            await anchorCursorToBill(tx, provider, found.billDate);
          } else if (pick.useAdvance && billAmount - prep.amount > 0.005) {
            advanceUsed = round2(Math.min(Number(provider.advanceBalance), billAmount - prep.amount));
          }
          billNote = `bill due ${formatBillDate(found.dueDate)} paid`;
        }
        // An electricity bill's readings, typed with the payment: each
        // register's units when both of its readings are there.
        const rd = pick.readings;
        // Only with a current reading: a previous one alone (carried over
        // by the form) must not wipe what the bill already holds.
        if (provider.kind === "ELECTRICITY" && rd && (rd.currentReading != null || rd.exportCurrentReading != null)) {
          const exportToo = provider.netMetered;
          await tx.utilityBill.update({
            where: { id: bill.id },
            data: {
              previousReading: rd.previousReading ?? null,
              currentReading: rd.currentReading ?? null,
              unitsConsumed: unitsBetween(rd.previousReading, rd.currentReading),
              ...(exportToo
                ? {
                    exportPreviousReading: rd.exportPreviousReading ?? null,
                    exportCurrentReading: rd.exportCurrentReading ?? null,
                    unitsExported: unitsBetween(rd.exportPreviousReading, rd.exportCurrentReading),
                  }
                : {}),
            },
          });
          const imported = unitsBetween(rd.previousReading, rd.currentReading);
          const exported = exportToo ? unitsBetween(rd.exportPreviousReading, rd.exportCurrentReading) : null;
          const net = netUnits(imported, exported);
          if (net != null) billNote += ` · ${fmtUnits(net)} units billed`;
          else if (imported != null) billNote += ` · ${fmtUnits(imported)} units`;
        }
        const r = await writeBillPayment(tx, {
          workspaceId: actor.workspaceId,
          userId: actor.userId,
          provider,
          bill,
          cashAmount: prep.amount,
          advanceApplied: advanceUsed,
          paidOn,
          accountId,
          cardId,
          categoryId,
          description,
        });
        await claim(tx, r.transactionId);
      });
      message = `Recorded as the ${provider.providerName} ${billNote}${
        advanceUsed > 0 ? ` · ${inr(advanceUsed)} from the advance` : ""
      }`;
    }
  } catch (e) {
    if (e instanceof ReplyError) throw new FormError(e.plain ?? e.message, 409);
    if (e instanceof UtilityPayError) throw new FormError(e.message, 409);
    if (isAdvanceNonNegViolation(e)) throw new FormError(ADVANCE_NONNEG_MESSAGE, 409);
    throw e;
  }

  await pushAlert(alert.id).catch((e) => console.warn("[bank-alerts] refresh failed", e));
  if (conn.telegramChatId) {
    await tg
      .sendMessage(conn.telegramChatId, `✅ ${esc(message)} · ${inr(prep.amount)}`, {
        replyTo: alert.telegramMessageId ?? undefined,
      })
      .catch((e) => console.warn("[bank-alerts] confirmation failed", e));
  }
  return { status: "RECORDED", message };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Record an alert as money sent to, or received from, a contact — the
 * transaction dialog's "To someone" transfer, or the contact page's Settle:
 *
 *  - `owed`: a debit they'll pay back (Expect this back) or a credit the
 *    user will (I'll pay this back) — createTransfer with the obligation.
 *  - `settle`: it pays down what's already owed that way, oldest first,
 *    through settleContactCharges; anything beyond is a new debt the
 *    other way, a gift or advance credit, as the user says.
 *  - `none`: a plain transfer, nothing owed.
 *
 * The alert links to the transaction on its own account and closes in the
 * same database transaction.
 */
async function recordContact(
  conn: Conn,
  prep: Prepared,
  body: RecordBody,
  date: Date | undefined,
): Promise<{ status: string; message: string }> {
  const { actor, alert } = prep;
  const own = prep.accountId;
  if (!own) throw new FormError("Pick the account for this alert first.");
  const debit = alert.direction === "DEBIT";
  const contact = body.contactId
    ? await prisma.contact.findUnique({
        where: { id: body.contactId },
        select: { id: true, name: true, workspaceId: true, active: true },
      })
    : null;
  if (!contact || contact.workspaceId !== actor.workspaceId || !contact.active) {
    throw new FormError(debit ? "Pick who you sent it to." : "Pick who sent it.");
  }
  const purpose = body.purpose;
  if (!purpose) {
    throw new FormError(
      debit
        ? `Say what this is — lent to ${contact.name}, paying them back, or nothing owed.`
        : `Say what this is — ${contact.name} paying you back, borrowed from them, or nothing owed.`,
    );
  }
  if (debit) {
    const short = await shortfall(own, prep.amount);
    if (short) throw new FormError(short);
  }
  const amount = prep.amount;
  const day = (date ?? alertDate(alert)).toISOString().slice(0, 10);
  const notes = body.description.trim() || null;
  const ctx = { workspaceId: actor.workspaceId, userId: actor.userId };
  const now = new Date();
  // Inside the write's own database transaction: a second tap, a text
  // reply or the web page racing this must not record the money twice.
  const claim = async (tx: Prisma.TransactionClient, transactionId: string | null) => {
    const claimed = await tx.bankAlert.updateMany({
      where: { id: alert.id, status: BankAlertStatus.PENDING },
      data: { status: BankAlertStatus.RECORDED, transactionId, resolvedAt: now, note: null },
    });
    if (claimed.count !== 1) throw new ReplyError("This alert has already been handled.");
  };

  let message: string;
  try {
    if (purpose === "settle") {
      if (!checkRoutePermission(actor.session, "members", "write").allowed) {
        throw new FormError("You don't have access to settle with contacts in this workspace.", 403);
      }
      // Debit → paying back what I owe them; credit → them paying back.
      const direction = debit ? MemberChargeDirection.USER_OWES : MemberChargeDirection.OWED_TO_USER;
      const open = await prisma.memberCharge.findMany({
        where: {
          workspaceId: actor.workspaceId,
          beneficiaryContactId: contact.id,
          direction,
          status: { in: [MemberChargeStatus.OUTSTANDING, MemberChargeStatus.PARTIAL] },
        },
        select: {
          id: true,
          amount: true,
          settledAmount: true,
          createdAt: true,
          originSplit: { select: { transaction: { select: { date: true } } } },
        },
      });
      // Oldest first — as the Settle dialog spreads a payment.
      const when = (c: (typeof open)[number]) => (c.originSplit?.transaction.date ?? c.createdAt).getTime();
      open.sort((x, y) => when(x) - when(y));
      const lines: Array<{ chargeId: string; amount: number }> = [];
      let left = amount;
      for (const c of open) {
        const remaining = round2(Number(c.amount) - Number(c.settledAmount));
        const take = round2(Math.min(remaining, left));
        if (take <= 0.005) continue;
        lines.push({ chargeId: c.id, amount: take });
        left = round2(left - take);
        if (left <= 0.005) break;
      }
      if (!lines.length) {
        throw new FormError(
          debit
            ? `You don't owe ${contact.name} anything — pick “Lent” or “Nothing owed”.`
            : `${contact.name} doesn't owe you anything — pick “Borrowed” or “Nothing owed”.`,
        );
      }
      const leftover = round2(amount - lines.reduce((sum, l) => sum + l.amount, 0));
      if (leftover > 0.005 && !body.leftover) {
        throw new FormError(
          `${inr(leftover)} of this is more than ${debit ? `you owed ${contact.name}` : `${contact.name} owed you`} — say what the extra is.`,
        );
      }
      const r = await settleContactCharges(
        ctx,
        actor.session,
        contact.id,
        {
          lines,
          accountId: own,
          // A credit card books through its own account; a debit card's
          // money is its bank account's, extra and all.
          cardId: prep.cardKind === "CREDIT" ? alert.cardId : null,
          paidAt: day,
          notes: notes ?? undefined,
          receivedAmount: amount,
          ...(leftover > 0.005 ? { leftover: { amount: leftover, kind: body.leftover! } } : {}),
        },
        (tx, res) => claim(tx, res.transactionId ?? res.leftover?.transactionId ?? null),
      );
      const settled = inr(r.totalSettled);
      message = debit ? `Paid ${contact.name} back ${settled}` : `${contact.name} paid back ${settled}`;
      if (r.leftover) {
        message +=
          r.leftover.kind === "OBLIGATION"
            ? ` · the extra ${inr(r.leftover.amount)} is now owed ${debit ? "to you" : `to ${contact.name}`}`
            : r.leftover.kind === "GIFT"
              ? ` · the extra ${inr(r.leftover.amount)} as a gift`
              : ` · the extra ${inr(r.leftover.amount)} held as advance credit`;
      }
    } else {
      if (!checkRoutePermission(actor.session, "transfers", "write").allowed) {
        throw new FormError("You don't have access to record transfers in this workspace.", 403);
      }
      const owed = purpose === "owed";
      const parsed = transferCreateSchema.safeParse({
        ...(debit ? { fromAccountId: own, toContactId: contact.id } : { fromContactId: contact.id, toAccountId: own }),
        amount,
        date: day,
        notes,
        expectBack: debit && owed,
        oweBack: !debit && owed,
      });
      if (!parsed.success) throw new FormError(parsed.error.issues[0]?.message ?? "That transfer isn't valid.");
      await createTransfer(ctx, actor.session, parsed.data, (tx, r) => claim(tx, debit ? r.fromLegId : r.toLegId));
      message = debit
        ? owed
          ? `Lent ${contact.name} ${inr(amount)} — they owe you`
          : `Sent ${contact.name} ${inr(amount)}`
        : owed
          ? `Borrowed ${inr(amount)} from ${contact.name} — you owe them`
          : `Received ${inr(amount)} from ${contact.name}`;
    }
  } catch (e) {
    if (e instanceof FormError) throw e;
    if (e instanceof ReplyError) throw new FormError(e.plain ?? e.message, 409);
    if (e instanceof SettleError || e instanceof TransferError || e instanceof BrokerageError) {
      throw new FormError(e.message, e.status === 403 ? 403 : e.status === 404 ? 404 : 400);
    }
    if (isChargeOverSettleViolation(e)) throw new FormError(CHARGE_OVERSETTLE_MESSAGE, 409);
    if (isContactAdvanceViolation(e)) throw new FormError(CONTACT_ADVANCE_MESSAGE, 409);
    throw e;
  }

  await pushAlert(alert.id).catch((e) => console.warn("[bank-alerts] refresh failed", e));
  if (conn.telegramChatId) {
    await tg
      .sendMessage(conn.telegramChatId, `✅ ${esc(message)}`, { replyTo: alert.telegramMessageId ?? undefined })
      .catch((e) => console.warn("[bank-alerts] confirmation failed", e));
  }
  return { status: "RECORDED", message };
}

// ── investment emails: Coin mutual fund allotments ──────────────────────

/** A Coin allotment's numbers, kept on the alert. */
type FundDetails = FundAllotment & { type: "MF_BUY"; holdingId: string | null };

function fundDetails(d: Prisma.JsonValue | null | undefined): FundDetails | null {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  return (d as { type?: unknown }).type === "MF_BUY" ? (d as unknown as FundDetails) : null;
}

/** Every Coin purchase remembers the account it was paid from under this one key. */
const FUND_SOURCE_KEY = "ZERODHA|MF|";

function jsonObject(v: Prisma.JsonValue | null | undefined): Record<string, Prisma.JsonValue> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Prisma.JsonValue>) : {};
}

function metaString(meta: Prisma.JsonValue | null | undefined, key: string): string | null {
  const v = jsonObject(meta)[key];
  return typeof v === "string" && v ? v : null;
}

type FundHolding = {
  id: string;
  name: string;
  kind: string;
  symbol: string | null;
  units: number;
  folio: string | null;
  walletId: string | null;
  walletName: string | null;
};

/** The rupee holdings a purchase can go into — mutual funds for a Coin allotment, stocks too for a bank debit. */
async function fundHoldings(actor: Actor, kinds: HoldingKind[] = ["MUTUAL_FUND", "SIP"]): Promise<FundHolding[]> {
  const rows = await prisma.investment.findMany({
    where: {
      workspaceId: actor.workspaceId,
      active: true,
      kind: { in: kinds },
      AND: [{ OR: [{ currency: null }, { currency: "INR" }] }, visibilityFilter(actor.session, actor.ownOnly)],
    },
    select: {
      id: true,
      name: true,
      kind: true,
      symbol: true,
      quantity: true,
      metadata: true,
      brokerageAccountId: true,
      brokerageAccount: { select: { name: true } },
    },
    orderBy: { name: "asc" },
  });
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    symbol: r.symbol,
    units: Number(r.quantity ?? 0),
    folio: metaString(r.metadata, "folio"),
    walletId: r.brokerageAccountId,
    walletName: r.brokerageAccount?.name ?? null,
  }));
}

const DAY_MS = 86_400_000;

/** A buy of this fund already in the books around that day — entered by hand or from a reminder. */
async function fundDuplicate(
  workspaceId: string,
  holdingId: string | null,
  fund: FundAllotment,
  day: Date,
): Promise<string | null> {
  if (!holdingId) return null;
  const t = await prisma.transaction.findFirst({
    where: {
      workspaceId,
      investmentId: holdingId,
      investmentAction: "BUY",
      date: { gte: new Date(day.getTime() - 7 * DAY_MS), lte: new Date(day.getTime() + 7 * DAY_MS) },
      // Unlike a bank debit, the same units of the same fund twice in a week
      // is the same purchase — even one an earlier alert recorded.
      OR: [{ investmentQty: fund.units }, { amount: fund.total }, { amount: fund.invested }],
    },
    select: { date: true, amount: true },
  });
  return t ? `Already in the books: ${inr(Number(t.amount))} into this fund on ${dayLabel(t.date)}` : null;
}

/** The SIP instalment reminder an allotment on `day` pays. */
async function sipReminderFor(workspaceId: string, investmentId: string, day: Date) {
  return prisma.investmentReminder.findFirst({
    where: {
      workspaceId,
      investmentId,
      kind: "SIP_BUY",
      status: "UPCOMING",
      dueDate: { gte: new Date(day.getTime() - 12 * DAY_MS), lte: new Date(day.getTime() + 5 * DAY_MS) },
    },
    orderBy: { dueDate: "asc" },
    select: { id: true, dueDate: true },
  });
}

/** The investment category for a holding's kind — "Stock", "SIP" or "Mutual Fund", the workspace's own first. */
async function investCategoryId(actor: Actor, kind: string): Promise<string | null> {
  const names = kind === "STOCK" ? ["Stock"] : kind === "SIP" ? ["SIP", "Mutual Fund"] : ["Mutual Fund"];
  const rows = await prisma.category.findMany({
    where: {
      types: { has: "INVESTMENT" },
      OR: [{ workspaceId: null, isDefault: true }, { workspaceId: actor.workspaceId }],
      AND: [{ OR: names.map((n) => ({ name: { equals: n, mode: "insensitive" as const } })) }],
    },
    select: { id: true, workspaceId: true, name: true },
  });
  for (const n of names) {
    const hits = rows.filter((r) => r.name.toLowerCase() === n.toLowerCase());
    const hit = hits.find((r) => r.workspaceId) ?? hits[0];
    if (hit) return hit.id;
  }
  return null;
}

/**
 * The AMFI scheme a fund's name is — its code values the new holding, and its
 * official name titles it. Null when AMFI can't be reached or two fit.
 */
async function amfiSchemeFor(
  fund: string,
  timeoutMs = 8000,
): Promise<{ code: string; name: string; fundHouse: string } | null> {
  try {
    const schemes = await Promise.race([
      loadAmfiSchemes(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("AMFI timed out")), timeoutMs)),
    ]);
    let best: typeof schemes = [];
    let bestFit = Infinity;
    for (const sc of schemes) {
      const fit = fundFit(sc.name, fund);
      if (fit == null) continue;
      if (fit < bestFit) {
        best = [sc];
        bestFit = fit;
      } else if (fit === bestFit) best.push(sc);
    }
    return best.length === 1 ? { code: best[0].schemeCode, name: best[0].name, fundHouse: best[0].fundHouse } : null;
  } catch (e) {
    console.warn("[bank-alerts] AMFI lookup failed", e);
    return null;
  }
}

/** "PARAG PARIKH FLEXI CAP FUND - DIRECT PLAN GROWTH" → "Parag Parikh Flexi Cap Fund - Direct Plan Growth". */
function titleCaseFund(name: string): string {
  return name.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\bIdcw\b/g, "IDCW");
}

/** Words of a bank payee that say the money went into an investment. */
const INVEST_PAYEE = /zerodha|coin|iccl|indian clearing|clearing corp|nsccl|nse clearing|\bbse\b|\bnse\b|mutual|\bamc\b|cams|kfin|bsestar|groww|kuvera|upstox|paytm money/i;

/** A pending bank debit for the same money: the purchase seen from the bank's side. */
async function fundBankPair(
  conn: { id: string },
  a: { id: string; receivedAt: Date; occurredOn: Date | null },
  fund: FundAllotment,
): Promise<{ id: string; amount: number; label: string; accountKey: string | null } | null> {
  const day = (a.occurredOn ?? a.receivedAt).getTime();
  const rows = await prisma.bankAlert.findMany({
    where: {
      connectionId: conn.id,
      id: { not: a.id },
      status: { in: [BankAlertStatus.PENDING, BankAlertStatus.DUPLICATE] },
      direction: "DEBIT",
      instrument: { not: "MF" },
      amount: { in: [fund.total, fund.invested] },
      // The money leaves first: a purchase allots a day or two after the
      // order, a new fund offer only when the offer closes.
      receivedAt: { gte: new Date(day - 10 * DAY_MS), lte: new Date(day + 3 * DAY_MS) },
    },
    select: {
      id: true,
      amount: true,
      counterparty: true,
      receivedAt: true,
      accountId: true,
      cardId: true,
      bank: true,
      instrument: true,
      last4: true,
      sender: true,
    },
    orderBy: { receivedAt: "asc" },
  });
  const hit = rows.find((r) => INVEST_PAYEE.test(r.counterparty ?? "")) ?? (rows.length === 1 && !rows[0].counterparty ? rows[0] : null);
  if (!hit) return null;
  return {
    id: hit.id,
    amount: Number(hit.amount),
    label: `−${inr(Number(hit.amount))} from ${sourceLabelOf(hit)}${hit.counterparty ? ` to ${hit.counterparty}` : ""} · ${dayLabel(hit.receivedAt)}`,
    /** What paid, in the pickers' terms: the card, else the bank account. */
    accountKey: hit.cardId ? `card:${hit.cardId}` : hit.accountId ? `account:${hit.accountId}` : null,
  };
}

/** Store a Zerodha / CDSL / NSE / BSE / registrar email: Coin allotments one alert per fund, the rest set aside. */
async function storeInvestAlerts(
  conn: { id: string; workspaceId: string; telegramChatId: string | null },
  actor: Actor,
  msg: IngestMessage,
  parsed: ParsedInvest,
): Promise<IngestResult> {
  const base = {
    workspaceId: conn.workspaceId,
    connectionId: conn.id,
    sender: msg.sender.slice(0, 200),
    subject: msg.subject.slice(0, 300),
    receivedAt: new Date(msg.receivedAt),
  };
  if (parsed.kind === "IGNORED") {
    const row = await prisma.bankAlert.create({
      data: { ...base, messageId: msg.messageId, status: BankAlertStatus.IGNORED, note: parsed.reason, bank: parsed.sender },
    });
    return { messageId: msg.messageId, status: row.status, alertId: row.id, note: parsed.reason };
  }

  const holdings = await fundHoldings(actor);
  const saved = await prisma.bankAlertSource.findUnique({
    where: { connectionId_sourceKey: { connectionId: conn.id, sourceKey: FUND_SOURCE_KEY } },
    select: { accountId: true },
  });
  const day = ymdToDate(parsed.occurredOn ?? istDate(msg.receivedAt));
  let first: IngestResult | null = null;
  for (const [i, fund] of parsed.funds.entries()) {
    const holding = pickHolding(fund, holdings);
    // A fund held in a brokerage is bought from its wallet; anything else
    // from the account Coin purchases were last paid from.
    const accountId = holding?.walletId ?? saved?.accountId ?? null;
    const duplicate = await fundDuplicate(conn.workspaceId, holding?.id ?? null, fund, day);
    const options = accountId ? [] : (await sourceOptionsFor(actor, "ACCOUNT")).map((o) => o.key);
    const row = await prisma.bankAlert.create({
      data: {
        ...base,
        // One email can allot several funds: each is its own alert.
        messageId: i === 0 ? msg.messageId : `${msg.messageId}#${i + 1}`,
        status: duplicate ? BankAlertStatus.DUPLICATE : BankAlertStatus.PENDING,
        note: duplicate,
        excerpt: parsed.excerpt,
        bank: parsed.sender,
        instrument: "MF",
        sourceKey: FUND_SOURCE_KEY,
        direction: "DEBIT",
        amount: fund.total,
        occurredOn: day,
        counterparty: fund.fund,
        reference: fund.folio,
        accountId,
        sourceOptions: options,
        details: { type: "MF_BUY", ...fund, holdingId: holding?.id ?? null },
      },
    });
    try {
      await pushAlert(row.id);
    } catch (e) {
      console.warn("[bank-alerts] telegram send failed", e);
    }
    first ??= { messageId: msg.messageId, status: row.status, alertId: row.id, note: duplicate ?? undefined };
  }
  return first!;
}

/** A Coin allotment in Telegram: what was bought, where it goes, what paid. */
async function renderFundAlert(a: AlertWithView, fund: FundDetails): Promise<{ html: string; keyboard: tg.Keyboard }> {
  const lines = [
    `📈 <b>Mutual fund ${inr(fund.total)}</b>`,
    esc(fund.fund),
    `${fund.units} units @ ${inr(fund.nav)}${fund.stampDuty ? ` · stamp duty ${inr(fund.stampDuty)}` : ""}`,
    `${fund.folio ? `Folio ${esc(fund.folio)} · ` : ""}${dayLabel(a.occurredOn ?? a.receivedAt)} · Coin`,
  ];
  const holding = fund.holdingId
    ? await prisma.investment.findUnique({ where: { id: fund.holdingId }, select: { name: true } })
    : null;
  const keyboard: tg.Keyboard = [];
  const base = tg.miniAppBaseUrl();
  const paidFrom = a.account?.name;
  if (a.status === BankAlertStatus.PENDING) {
    lines.push(holding ? `Into <b>${esc(holding.name)}</b>` : "Into <i>a new holding</i>");
    lines.push(paidFrom ? `Paid from <b>${esc(paidFrom)}</b>` : "<i>Which account paid for it?</i>");
    if (base) keyboard.push([{ text: "📝 Fill in", web_app: { url: `${base}/tg/alert?id=${a.id}` } }]);
    lines.push(
      "",
      base
        ? `Tap <b>📝 Fill in</b> to check and save${paidFrom ? "" : " — or pick the account below first"}.`
        : "Record it from the Bank alerts page in the app.",
    );
    if (!paidFrom) {
      const opts = await labelSourceOptions(a.sourceOptions);
      for (let i = 0; i < opts.length; i += 2) {
        keyboard.push(
          opts.slice(i, i + 2).map((o, j) => ({ text: o.label.slice(0, 56), callback_data: `src:${a.id}:${i + j}` })),
        );
      }
    }
    keyboard.push([{ text: "⏭ Skip", callback_data: `sk:${a.id}` }]);
  } else if (a.status === BankAlertStatus.RECORDED) {
    lines.push("", a.transaction ? `✅ <b>Recorded</b> · “${esc(a.transaction.description)}”` : "✅ Recorded");
  } else if (a.status === BankAlertStatus.ALREADY_RECORDED) {
    lines.push("", "☑️ <b>Already recorded</b>");
  } else if (a.status === BankAlertStatus.SKIPPED) {
    lines.push("", "⏭ Skipped");
  } else if (a.status === BankAlertStatus.DUPLICATE) {
    lines.push("", `🔁 ${esc(a.note ?? "Looks already recorded")}`);
    keyboard.push([
      { text: "📝 Record anyway", callback_data: `rec:${a.id}` },
      { text: "👍 Yes, it's recorded", callback_data: `ok:${a.id}` },
    ]);
  }
  return { html: lines.join("\n"), keyboard };
}

/** The form's investment section for a Coin allotment. */
async function fundFormView(
  conn: Conn,
  actor: Actor,
  a: { id: string; receivedAt: Date; occurredOn: Date | null },
  fund: FundDetails,
) {
  const holdings = await fundHoldings(actor);
  const suggested =
    fund.holdingId && holdings.some((h) => h.id === fund.holdingId) ? fund.holdingId : (pickHolding(fund, holdings)?.id ?? null);
  const [reminder, scheme, bankPair] = await Promise.all([
    suggested ? sipReminderFor(actor.workspaceId, suggested, a.occurredOn ?? a.receivedAt) : null,
    // Only looked up when no holding fits — then a new one is the likely pick.
    suggested ? null : amfiSchemeFor(fund.fund, 4000),
    fundBankPair(conn, a, fund),
  ]);
  return {
    fund: fund.fund,
    folio: fund.folio,
    nav: fund.nav,
    units: fund.units,
    invested: fund.invested,
    stampDuty: fund.stampDuty,
    total: fund.total,
    holdings: holdings.map((h) => ({
      id: h.id,
      name: h.name,
      kind: h.kind,
      symbol: h.symbol,
      units: h.units,
      wallet: h.walletId ? { id: h.walletId, name: h.walletName ?? "Brokerage wallet" } : null,
    })),
    suggestedHolding: suggested,
    /** The SIP due this instalment clears, for the suggested holding. */
    reminderDue: reminder ? reminder.dueDate.toISOString().slice(0, 10) : null,
    /** What a new holding is called unless the user renames it: AMFI's name for the scheme. */
    newName: scheme?.name ?? titleCaseFund(fund.fund),
    /** AMFI's code for that name, when it was found. */
    newSchemeCode: scheme?.code ?? null,
    bankPair,
  };
}

// ── buying into a holding: shared by Coin allotments and bank debits ─────

type HoldingKind = "MUTUAL_FUND" | "SIP" | "STOCK";

type BuyHolding = {
  id: string;
  name: string;
  kind: string;
  brokerageAccountId: string | null;
  metadata: Prisma.JsonValue;
};

/** An existing holding a purchase can go into: the user's own, active, rupee, one of `kinds`. */
async function loadBuyHolding(actor: Actor, id: string, kinds: HoldingKind[]): Promise<BuyHolding> {
  const inv = await prisma.investment.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      workspaceId: true,
      kind: true,
      currency: true,
      active: true,
      brokerageAccountId: true,
      metadata: true,
      ownerUserId: true,
      sharedWithUserIds: true,
    },
  });
  if (
    !inv ||
    inv.workspaceId !== actor.workspaceId ||
    !inv.active ||
    !(kinds as string[]).includes(inv.kind) ||
    (inv.currency != null && inv.currency !== "INR") ||
    !canAccessRecord(actor.session, inv)
  ) {
    throw new FormError("Pick the holding this went into.");
  }
  return inv;
}

/** A new holding as the form describes it, checked. */
type NewHolding = {
  kind: HoldingKind;
  name: string;
  walletId: string | null;
  walletName: string | null;
  schemeCode: string | null;
  fundHouse: string | null;
  symbol: string | null;
  exchange: string | null;
  folio: string | null;
};

/**
 * Check the form's new holding: a stock picked from the list (NSE or BSE —
 * a US stock is bought in dollars, from the Investments page), a fund by
 * its AMFI scheme, and the brokerage wallet it's held in under the app's
 * own rules. `fund` is a Coin allotment's fund, looked up on AMFI when the
 * user didn't pick a scheme.
 */
async function checkNewHolding(
  actor: Actor,
  nh: RecordBody["newHolding"],
  opts: { kinds: HoldingKind[]; fund?: FundDetails },
): Promise<NewHolding> {
  const kind = nh?.kind ?? "MUTUAL_FUND";
  if (!opts.kinds.includes(kind)) throw new FormError("Pick what kind of holding this is.");
  let name = nh?.name.trim() ?? "";
  let schemeCode: string | null = null;
  let fundHouse: string | null = null;
  let symbol: string | null = null;
  let exchange: string | null = null;
  if (kind === "STOCK") {
    if (!nh?.symbol) throw new FormError("Pick the stock from the list.");
    if (nh.exchange !== "NSE" && nh.exchange !== "BSE") {
      throw new FormError("Only NSE and BSE stocks here — a US stock is bought in dollars, so record it from the Investments page.");
    }
    symbol = nh.symbol.toUpperCase();
    exchange = nh.exchange;
  } else if (nh?.schemeCode) {
    const s = await fundByCode(nh.schemeCode);
    schemeCode = nh.schemeCode;
    fundHouse = s?.fundHouse ?? null;
    if (!name) name = s?.name ?? "";
  } else if (opts.fund) {
    const s = await amfiSchemeFor(opts.fund.fund);
    schemeCode = s?.code ?? null;
    fundHouse = s?.fundHouse ?? null;
    if (!name) name = s?.name ?? titleCaseFund(opts.fund.fund);
  }
  if (name.length < 2) throw new FormError("Name the new holding.");

  let walletId: string | null = null;
  let walletName: string | null = null;
  if (nh?.walletId) {
    try {
      const w = await loadBrokerageForHolding({
        brokerageAccountId: nh.walletId,
        workspaceId: actor.workspaceId,
        session: actor.session,
        holdingKind: kind,
        holdingCurrency: "INR",
      });
      walletId = w.id;
      walletName = w.name;
    } catch (e) {
      if (e instanceof BrokerageError) throw new FormError(e.message);
      throw e;
    }
  }
  return {
    kind,
    name: name.slice(0, 120),
    walletId,
    walletName,
    schemeCode,
    fundHouse,
    symbol,
    exchange,
    folio: opts.fund?.folio ?? null,
  };
}

/**
 * Create the new holding, empty — the BUY that follows fills it. A SIP is set
 * up as the Investments page sets one up: monthly at this instalment's amount,
 * next due a month on, with a year of reminders.
 */
async function createHolding(
  tx: Prisma.TransactionClient,
  actor: Actor,
  h: NewHolding,
  day: Date,
  amount: number,
): Promise<string> {
  const nextDue = h.kind === "SIP" ? advanceDate(day, "MONTHLY") : null;
  const created = await tx.investment.create({
    data: {
      workspaceId: actor.workspaceId,
      ownerUserId: actor.userId,
      kind: h.kind,
      name: h.name,
      institution: h.walletName ?? h.fundHouse ?? undefined,
      brokerageAccountId: h.walletId,
      symbol: h.symbol ?? undefined,
      exchange: h.exchange ?? undefined,
      currency: "INR",
      amount: 0,
      quantity: 0,
      startedAt: day,
      ...(nextDue ? { premiumAmount: amount, premiumFrequency: "MONTHLY" as const, nextDueDate: nextDue } : {}),
      metadata: {
        ...(h.schemeCode ? { amfiSchemeCode: h.schemeCode } : {}),
        ...(h.folio ? { folio: h.folio } : {}),
      },
    },
    select: { id: true },
  });
  if (nextDue) {
    await tx.investmentReminder.createMany({
      data: computeReminderSchedule({ firstDueDate: nextDue, frequency: "MONTHLY", count: 12 }).map((d) => ({
        workspaceId: actor.workspaceId,
        investmentId: created.id,
        kind: "SIP_BUY" as const,
        dueDate: d,
        amount,
        status: "UPCOMING" as const,
      })),
    });
  }
  return created.id;
}

/**
 * Record a Coin allotment: a BUY into the holding — or into a new one the
 * user describes (held in a brokerage wallet or not, a SIP or not), valued by
 * its AMFI scheme. A holding in a brokerage is bought from that wallet;
 * otherwise from the account picked, which must hold the money. It clears
 * the SIP reminder it pays.
 *
 * The bank debit for the same money goes with it: when the bank paid for
 * the fund directly it closes as already recorded (the purchase is that
 * debit), and when the wallet paid it is recorded as the top-up from the
 * bank into the wallet — so both balances come out right.
 */
async function recordFundBuy(
  conn: Conn,
  prep: Prepared,
  body: RecordBody,
  date: Date | undefined,
): Promise<{ status: string; message: string }> {
  const { actor, alert } = prep;
  const fund = fundDetails(alert.details)!;
  if (!checkRoutePermission(actor.session, "investments", "write").allowed) {
    throw new FormError("You don't have access to record investments in this workspace.", 403);
  }
  const units = body.units ?? fund.units;
  const nav = body.price ?? fund.nav;
  const amount = prep.amount;
  if (!(units > 0) || !(nav > 0)) throw new FormError("Enter the units and the NAV.");
  const day = date ?? alertDate(alert);

  let holding: BuyHolding | null = null;
  let fresh: NewHolding | null = null;
  if (body.investmentId === "new") {
    fresh = await checkNewHolding(actor, body.newHolding, { kinds: ["MUTUAL_FUND", "SIP"], fund });
  } else if (body.investmentId) {
    holding = await loadBuyHolding(actor, body.investmentId, ["MUTUAL_FUND", "SIP"]);
  } else {
    throw new FormError("Pick the fund this went into, or add it as a new holding.");
  }

  const accountId = prep.accountId;
  if (!accountId) throw new FormError("Pick the account it was paid from.");

  // The bank's own alert for this money.
  let pair: { id: string; amount: number; accountId: string | null; day: Date } | null = null;
  if (body.closePairId) {
    const p = await prisma.bankAlert.findUnique({
      where: { id: body.closePairId },
      select: {
        id: true,
        connectionId: true,
        status: true,
        direction: true,
        amount: true,
        instrument: true,
        accountId: true,
        cardId: true,
        occurredOn: true,
        receivedAt: true,
      },
    });
    const fits =
      !!p &&
      p.connectionId === conn.id &&
      (p.status === BankAlertStatus.PENDING || p.status === BankAlertStatus.DUPLICATE) &&
      p.direction === "DEBIT" &&
      p.instrument !== "MF" &&
      [fund.total, fund.invested, amount].includes(Number(p.amount));
    if (!fits) throw new FormError("The bank alert isn't this purchase any more — untick it.", 409);
    pair = { id: p!.id, amount: Number(p!.amount), accountId: p!.cardId ? null : p!.accountId, day: alertDate(p!) };
  }

  const walletId = fresh ? fresh.walletId : (holding?.brokerageAccountId ?? null);
  let topUp: { fromAccountId: string; amount: number; day: Date } | null = null;
  try {
    if (walletId) {
      // A fund held in a brokerage is bought from that brokerage's wallet,
      // and the wallet has to hold the money — the app's own rule.
      if (accountId !== walletId) {
        throw new FormError(`${holding?.name ?? "This holding"} is held in a brokerage — it's bought from that brokerage's wallet.`);
      }
      const wallet = await prisma.account.findUniqueOrThrow({ where: { id: walletId } });
      if (pair) {
        // The bank debit is the money going into the wallet.
        if (!pair.accountId) {
          throw new FormError("The bank alert isn't linked to a bank account yet — pick its account there first, or untick it.");
        }
        if (pair.accountId === walletId) throw new FormError("The bank alert is the wallet's own — untick it.");
        const short = await shortfall(pair.accountId, pair.amount);
        if (short) throw new FormError(short);
        topUp = { fromAccountId: pair.accountId, amount: pair.amount, day: pair.day };
      }
      const need = round2(amount - (topUp?.amount ?? 0));
      if (need > 0.005) await assertWalletCanPay(wallet, { amountInr: need, fxAmount: null });
    } else {
      const acct = await prisma.account.findUnique({ where: { id: accountId }, select: { kind: true } });
      if (acct?.kind === "BROKERAGE") {
        throw new FormError(
          fresh
            ? "To buy from a brokerage wallet, say the new holding is held there."
            : "A brokerage wallet pays only for the holdings linked to it — pick the bank account, or link the fund to the wallet first.",
        );
      }
      const short = await shortfall(accountId, amount);
      if (short) throw new FormError(short);
    }
  } catch (e) {
    if (e instanceof BrokerageError) throw new FormError(e.message);
    throw e;
  }

  const reminder = holding ? await sipReminderFor(actor.workspaceId, holding.id, day) : null;
  const kind = (fresh?.kind ?? holding?.kind ?? "MUTUAL_FUND") as HoldingKind;
  const categoryId = await investCategoryId(actor, kind);
  const name = holding?.name ?? fresh!.name;
  const now = new Date();

  const buy = async (tx: Prisma.TransactionClient, topUpLegId: string | null) => {
    const claimed = await tx.bankAlert.updateMany({
      where: { id: alert.id, status: BankAlertStatus.PENDING },
      data: { status: BankAlertStatus.RECORDED, resolvedAt: now, note: null },
    });
    if (claimed.count !== 1) throw new ReplyError("This alert has already been handled.");
    let investmentId = holding?.id ?? null;
    if (!investmentId) {
      investmentId = await createHolding(tx, actor, fresh!, day, amount);
    } else if (fund.folio && !metaString(holding!.metadata, "folio")) {
      // Remembered so the next allotment for this folio finds it at once.
      await tx.investment.update({
        where: { id: investmentId },
        data: { metadata: { ...jsonObject(holding!.metadata), folio: fund.folio } },
      });
    }
    const { transactionId } = await recordInvestmentBuy(tx, {
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      investmentId,
      amount,
      units,
      price: nav,
      date: day,
      accountId,
      description: body.description.trim() || `${reminder || kind === "SIP" ? "SIP buy" : "Buy"} · ${name}`,
      categoryId,
      reminderId: reminder?.id ?? null,
    });
    await tx.bankAlert.update({
      where: { id: alert.id },
      data: { transactionId, details: { ...fund, holdingId: investmentId } },
    });
    if (pair) {
      const c = await tx.bankAlert.updateMany({
        where: { id: pair.id, status: { in: [BankAlertStatus.PENDING, BankAlertStatus.DUPLICATE] } },
        data: topUpLegId
          ? { status: BankAlertStatus.RECORDED, transactionId: topUpLegId, resolvedAt: now, note: null }
          : { status: BankAlertStatus.ALREADY_RECORDED, resolvedAt: now, note: `Recorded with the ${name} purchase` },
      });
      if (c.count !== 1) throw new ReplyError("The bank alert was handled meanwhile.");
    }
  };

  await runBuy(actor, topUp && walletId ? { ...topUp, walletId, notes: `Top-up for ${name}` } : null, buy);

  for (const id of [alert.id, pair?.id]) {
    if (id) await pushAlert(id).catch((e) => console.warn("[bank-alerts] refresh failed", e));
  }
  const message = `Bought ${units} units of ${name} @ ${inr(nav)}${fresh ? " · new holding added" : ""}${
    reminder ? " · SIP instalment cleared" : ""
  }${pair ? (topUp ? " · bank debit recorded as the wallet top-up" : " · bank alert closed") : ""}`;
  if (conn.telegramChatId) {
    await tg
      .sendMessage(conn.telegramChatId, `✅ ${esc(message)} · ${inr(amount)}`, { replyTo: alert.telegramMessageId ?? undefined })
      .catch((e) => console.warn("[bank-alerts] confirmation failed", e));
  }
  return { status: "RECORDED", message };
}

/**
 * Run a purchase's writes in one database transaction — after the top-up
 * transfer into the wallet when there is one, so the wallet holds the money
 * the buy takes out of it.
 */
async function runBuy(
  actor: Actor,
  topUp: { fromAccountId: string; walletId: string; amount: number; day: Date; notes: string } | null,
  buy: (tx: Prisma.TransactionClient, topUpLegId: string | null) => Promise<void>,
): Promise<void> {
  try {
    if (topUp) {
      const parsed = transferCreateSchema.safeParse({
        fromAccountId: topUp.fromAccountId,
        toAccountId: topUp.walletId,
        amount: topUp.amount,
        date: topUp.day.toISOString().slice(0, 10),
        notes: topUp.notes.slice(0, 200),
      });
      if (!parsed.success) throw new FormError(parsed.error.issues[0]?.message ?? "That top-up isn't valid.");
      await createTransfer({ workspaceId: actor.workspaceId, userId: actor.userId }, actor.session, parsed.data, (tx, r) =>
        buy(tx, r.fromLegId),
      );
    } else {
      await prisma.$transaction((tx) => buy(tx, null), { timeout: 15_000, maxWait: 10_000 });
    }
  } catch (e) {
    if (e instanceof ReplyError) throw new FormError(e.plain ?? e.message, 409);
    if (e instanceof TransferError || e instanceof BrokerageError) {
      throw new FormError(e.message, e.status === 403 ? 403 : e.status === 404 ? 404 : 400);
    }
    throw e;
  }
}

/**
 * Record a bank debit as an investment, as the transaction page's Invest tab
 * would: a stock or fund bought into a holding, or into a new one. A holding
 * kept in a brokerage is bought from its wallet — then this debit is the
 * top-up into the wallet (a transfer from the bank), and the buy comes out
 * of the wallet for what it cost, the rest staying there. Otherwise the
 * debit itself is the purchase.
 */
async function recordDebitBuy(
  conn: Conn,
  prep: Prepared,
  body: RecordBody,
  date: Date | undefined,
): Promise<{ status: string; message: string }> {
  const { actor, alert } = prep;
  if (!checkRoutePermission(actor.session, "investments", "write").allowed) {
    throw new FormError("You don't have access to record investments in this workspace.", 403);
  }
  if (prep.type !== "EXPENSE") throw new FormError("Only money going out can be recorded as a purchase.");
  const units = body.units;
  const price = body.price;
  if (!(units && units > 0) || !(price && price > 0)) throw new FormError("Enter the quantity and the price.");
  const accountId = prep.accountId;
  if (!accountId) throw new FormError("Pick the account for this alert first.");
  const day = date ?? alertDate(alert);
  const amount = prep.amount;

  const kinds: HoldingKind[] = ["STOCK", "MUTUAL_FUND", "SIP"];
  let holding: BuyHolding | null = null;
  let fresh: NewHolding | null = null;
  if (body.investmentId === "new") fresh = await checkNewHolding(actor, body.newHolding, { kinds });
  else if (body.investmentId) holding = await loadBuyHolding(actor, body.investmentId, kinds);
  else throw new FormError("Pick the holding, or add it as a new one.");
  const walletId = fresh ? fresh.walletId : (holding?.brokerageAccountId ?? null);
  const name = holding?.name ?? fresh!.name;
  const kind = (fresh?.kind ?? holding?.kind) as HoldingKind;

  // What the buy itself cost — the whole debit, unless a wallet keeps the rest.
  const cost = walletId ? round2(body.cost ?? amount) : amount;
  if (!(cost > 0)) throw new FormError("Enter what the purchase cost.");
  try {
    if (walletId) {
      if (alert.cardId) throw new FormError("A card can't top up a brokerage wallet — record the buy from the Investments page.");
      if (accountId === walletId) throw new FormError("This alert is the wallet's own — pick the bank account it came from.");
      const short = await shortfall(accountId, amount);
      if (short) throw new FormError(short);
      const need = round2(cost - amount);
      if (need > 0.005) {
        const wallet = await prisma.account.findUniqueOrThrow({ where: { id: walletId } });
        await assertWalletCanPay(wallet, { amountInr: need, fxAmount: null });
      }
    } else {
      const short = await shortfall(accountId, amount);
      if (short) throw new FormError(short);
    }
  } catch (e) {
    if (e instanceof BrokerageError) throw new FormError(e.message);
    throw e;
  }

  const reminder = holding ? await sipReminderFor(actor.workspaceId, holding.id, day) : null;
  const categoryId = await investCategoryId(actor, kind);
  const now = new Date();
  const buy = async (tx: Prisma.TransactionClient, topUpLegId: string | null) => {
    const claimed = await tx.bankAlert.updateMany({
      where: { id: alert.id, status: BankAlertStatus.PENDING },
      data: { status: BankAlertStatus.RECORDED, resolvedAt: now, note: null },
    });
    if (claimed.count !== 1) throw new ReplyError("This alert has already been handled.");
    const investmentId = holding?.id ?? (await createHolding(tx, actor, fresh!, day, cost));
    const { transactionId } = await recordInvestmentBuy(tx, {
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      investmentId,
      amount: cost,
      units,
      price,
      date: day,
      accountId: walletId ?? accountId,
      cardId: walletId ? null : alert.cardId,
      description: body.description.trim() || `${reminder || kind === "SIP" ? "SIP buy" : "Buy"} · ${name}`,
      categoryId,
      reminderId: reminder?.id ?? null,
    });
    // The alert is the bank's side: the top-up when a wallet paid, else the buy.
    await tx.bankAlert.update({ where: { id: alert.id }, data: { transactionId: topUpLegId ?? transactionId } });
  };
  await runBuy(actor, walletId ? { fromAccountId: accountId, walletId, amount, day, notes: `Top-up for ${name}` } : null, buy);

  await pushAlert(alert.id).catch((e) => console.warn("[bank-alerts] refresh failed", e));
  const walletName = walletId
    ? (fresh?.walletName ?? (await prisma.account.findUnique({ where: { id: walletId }, select: { name: true } }))?.name ?? "the wallet")
    : null;
  const what = kind === "STOCK" ? `${units} ${units === 1 ? "share" : "shares"}` : `${units} units`;
  const kept = walletId ? round2(amount - cost) : 0;
  const message = `Bought ${what} of ${name} @ ${inr(price)}${fresh ? " · new holding added" : ""}${
    reminder ? " · SIP instalment cleared" : ""
  }${walletName ? ` · ${inr(amount)} topped up into ${walletName}${kept > 0.005 ? `, ${inr(kept)} left there` : ""}` : ""}`;
  if (conn.telegramChatId) {
    await tg
      .sendMessage(conn.telegramChatId, `✅ ${esc(message)} · ${inr(cost)}`, { replyTo: alert.telegramMessageId ?? undefined })
      .catch((e) => console.warn("[bank-alerts] confirmation failed", e));
  }
  return { status: "RECORDED", message };
}

// ── already in the books, skip, move back: the bank-alerts page ─────────

/** The signed-in user's connection in their active workspace. */
export async function connectionForUser(workspaceId: string, userId: string) {
  return prisma.bankAlertConnection.findUnique({ where: { workspaceId_userId: { workspaceId, userId } } });
}

/** For a member who sees only their own records: the entries they may link to. */
async function visibleTxnFilter(actor: Actor): Promise<Prisma.TransactionWhereInput> {
  if (!actor.ownOnly) return {};
  const visible = visibilityFilter(actor.session, true);
  const [accounts, cards] = await Promise.all([
    prisma.account.findMany({ where: { workspaceId: actor.workspaceId, ...visible }, select: { id: true } }),
    prisma.card.findMany({ where: { workspaceId: actor.workspaceId, ...visible }, select: { id: true } }),
  ]);
  return {
    OR: [
      { userId: actor.userId },
      { accountId: { in: accounts.map((a) => a.id) } },
      { cardId: { in: cards.map((c) => c.id) } },
    ],
  };
}

export type Candidate = {
  id: string;
  description: string;
  date: string;
  amount: number;
  what: string;
  place: string | null;
  /** Same amount on the alert's own account or card, within 3 days. */
  strong: boolean;
};

/** Entries the alert may already be recorded as, best first. With `query`, a search instead. */
export async function findCandidates(
  actor: Actor,
  alert: { id: string; amount: Prisma.Decimal | null; direction: string | null; accountId: string | null; cardId: string | null; occurredOn: Date | null; receivedAt: Date },
  query?: string,
): Promise<Candidate[]> {
  const DAY = 86_400_000;
  const on = alertDate(alert);
  const where: Prisma.TransactionWhereInput = {
    workspaceId: actor.workspaceId,
    bankAlert: null,
    ...(await visibleTxnFilter(actor)),
  };
  const q = query?.trim();
  if (q) {
    const n = Number(q.replace(/[₹,\s]/g, ""));
    where.AND = [
      {
        OR: [
          { description: { contains: q, mode: "insensitive" } },
          ...(Number.isFinite(n) && n > 0 ? [{ amount: n }] : []),
        ],
      },
      { date: { gte: new Date(on.getTime() - 90 * DAY), lte: new Date(on.getTime() + 30 * DAY) } },
    ];
  } else {
    if (alert.amount == null) return [];
    where.amount = alert.amount;
    where.date = { gte: new Date(on.getTime() - 7 * DAY), lte: new Date(on.getTime() + 7 * DAY) };
  }
  const rows = await prisma.transaction.findMany({
    where,
    select: {
      id: true,
      description: true,
      date: true,
      amount: true,
      type: true,
      investmentAction: true,
      accountId: true,
      cardId: true,
      account: { select: { name: true } },
      card: { select: { name: true } },
      category: { select: { name: true, parent: { select: { name: true } } } },
      transfer: {
        select: {
          fromAccountId: true,
          toAccountId: true,
          fromAccount: { select: { name: true } },
          toAccount: { select: { name: true } },
          fromContact: { select: { name: true } },
          toContact: { select: { name: true } },
        },
      },
    },
    orderBy: { date: "desc" },
    take: 30,
  });
  const out: Array<Candidate & { gap: number }> = [];
  for (const r of rows) {
    const leg = r.transfer ? (r.transfer.fromAccountId === r.accountId ? "out" : "in") : null;
    const moneyOut = leg ? leg === "out" : r.type === "EXPENSE" || (r.type === "INVESTMENT" && r.investmentAction !== "SELL");
    if (alert.direction === "DEBIT" && !moneyOut) continue;
    if (alert.direction === "CREDIT" && moneyOut) continue;
    const t = r.transfer;
    const what = t
      ? `Transfer · ${t.fromAccount?.name ?? t.fromContact?.name ?? "?"} → ${t.toAccount?.name ?? t.toContact?.name ?? "?"}`
      : r.category
        ? categoryLabel({ id: "", name: r.category.name, parentName: r.category.parent?.name ?? null })
        : r.type === "INVESTMENT"
          ? "Investment"
          : r.type === "INCOME"
            ? "Income"
            : "No category";
    const gap = Math.abs(r.date.getTime() - on.getTime()) / DAY;
    const sameSource = (!!alert.cardId && r.cardId === alert.cardId) || (!alert.cardId && !!alert.accountId && r.accountId === alert.accountId);
    out.push({
      id: r.id,
      description: r.description,
      date: r.date.toISOString(),
      amount: Number(r.amount),
      what,
      place: r.card?.name ?? r.account?.name ?? null,
      strong: sameSource && gap <= 3 && alert.amount != null && Number(r.amount) === Number(alert.amount),
      gap,
    });
  }
  out.sort((a, b) => Number(b.strong) - Number(a.strong) || a.gap - b.gap);
  return out.slice(0, 8).map((c) => ({ id: c.id, description: c.description, date: c.date, amount: c.amount, what: c.what, place: c.place, strong: c.strong }));
}

/**
 * The books already hold this alert. `link` is the entry it belongs to,
 * null for none, or "auto": the one clear match if there is exactly one
 * (`used` keeps a batch from linking two alerts to the same entry).
 */
export async function markAlreadyRecorded(
  conn: Conn,
  alertId: string,
  link: string | null | "auto",
  used: Set<string> = new Set(),
): Promise<{ ok: true; linked: boolean } | { error: string }> {
  const actor = await loadActor(conn);
  if (!actor) return { error: "You can no longer record transactions in this workspace." };
  const alert = await prisma.bankAlert.findUnique({ where: { id: alertId } });
  if (!alert || alert.connectionId !== conn.id) return { error: "Alert not found." };
  if (!OPEN_STATUSES.includes(alert.status)) return { error: "This alert has already been handled." };

  let txnId: string | null = null;
  if (link === "auto") {
    const fresh = (await findCandidates(actor, alert)).filter((c) => !used.has(c.id));
    const strong = fresh.filter((c) => c.strong);
    if (strong.length === 1) txnId = strong[0].id;
    else if (strong.length === 0 && fresh.length === 1 && alert.status === BankAlertStatus.DUPLICATE) txnId = fresh[0].id;
  } else if (link) {
    const t = await prisma.transaction.findFirst({
      where: { id: link, workspaceId: actor.workspaceId, ...(await visibleTxnFilter(actor)) },
      select: { bankAlert: { select: { id: true } } },
    });
    if (!t) return { error: "That entry wasn't found." };
    if (t.bankAlert) return { error: "That entry is already linked to another alert." };
    txnId = link;
  }
  if (txnId) used.add(txnId);
  try {
    const r = await prisma.bankAlert.updateMany({
      where: { id: alertId, status: { in: OPEN_STATUSES } },
      data: { status: BankAlertStatus.ALREADY_RECORDED, transactionId: txnId, resolvedAt: new Date(), note: null },
    });
    if (r.count !== 1) return { error: "This alert has already been handled." };
  } catch (e) {
    if ((e as { code?: string }).code === "P2002") return { error: "That entry is already linked to another alert." };
    throw e;
  }
  await pushAlert(alertId).catch((e) => console.warn("[bank-alerts] refresh failed", e));
  return { ok: true, linked: !!txnId };
}

export type MoveTarget = "PENDING" | "DUPLICATE" | "UNPARSED" | "IGNORED";

/**
 * Bring an alert back to "needs action" — after a skip, an "already
 * recorded", a wrong "ignored", or a recorded transaction deleted in the
 * app — or, for an undo, to the exact status it had (`to`).
 */
export async function moveBack(
  conn: Conn,
  alertId: string,
  to?: MoveTarget,
): Promise<{ ok: true; status: BankAlertStatus } | { error: string }> {
  const actor = await loadActor(conn);
  if (!actor) return { error: "You can no longer record transactions in this workspace." };
  const alert = await prisma.bankAlert.findUnique({ where: { id: alertId } });
  if (!alert || alert.connectionId !== conn.id) return { error: "Alert not found." };
  const from = alert.status;
  const movable =
    from === BankAlertStatus.SKIPPED ||
    from === BankAlertStatus.ALREADY_RECORDED ||
    from === BankAlertStatus.IGNORED ||
    (from === BankAlertStatus.RECORDED && !alert.transactionId) ||
    (from === BankAlertStatus.UNPARSED && to === "IGNORED");
  if (!movable) {
    return {
      error: from === BankAlertStatus.RECORDED ? "It's recorded — delete the transaction first to bring it back." : "It's already waiting for a decision.",
    };
  }
  const parsed = alert.amount != null && !!alert.direction;
  let target: BankAlertStatus =
    to === "IGNORED" ? BankAlertStatus.IGNORED : to === "UNPARSED" || !parsed ? BankAlertStatus.UNPARSED : BankAlertStatus.PENDING;
  let note = to === "IGNORED" || to === "UNPARSED" ? alert.note : null;
  if (target === BankAlertStatus.PENDING && (alert.accountId || alert.cardId)) {
    const dup = await findDuplicate(
      actor.workspaceId,
      { accountId: alert.accountId, cardId: alert.cardId },
      {
        amount: Number(alert.amount),
        direction: alert.direction!,
        occurredOn: alert.occurredOn?.toISOString().slice(0, 10) ?? null,
      } as ParsedTransaction,
    );
    if (dup) {
      target = BankAlertStatus.DUPLICATE;
      note = dup;
    }
  }
  const r = await prisma.bankAlert.updateMany({
    where: { id: alertId, status: from, ...(from === BankAlertStatus.RECORDED ? { transactionId: null } : {}) },
    data: { status: target, note, transactionId: null, skipReason: null, resolvedAt: null },
  });
  if (r.count !== 1) return { error: "It changed meanwhile — refresh and try again." };
  if (target === BankAlertStatus.PENDING || target === BankAlertStatus.DUPLICATE || alert.telegramMessageId) {
    await pushAlert(alertId).catch((e) => console.warn("[bank-alerts] refresh failed", e));
  }
  return { ok: true, status: target };
}

export type BulkResult = { id: string; ok: boolean; error?: string; linked?: boolean };

/** Telegram takes about one message a second to a chat; stay under it. */
const RESEND_GAP_MS = 350;
export const RESEND_MAX = 20;

/**
 * One action over many alerts. Each alert is handled on its own, so one
 * that changed meanwhile (say, recorded on Telegram) is reported and the
 * rest go ahead. `undo` holds what each changed alert was, for an Undo.
 */
export async function bulkAct(
  conn: Conn,
  action: "skip" | "already" | "resend" | "restore" | "undo",
  ids: string[],
  opts: { reason?: SkipReason | null; to?: Record<string, MoveTarget> } = {},
): Promise<{ results: BulkResult[]; undo: Array<{ id: string; to: MoveTarget }> }> {
  const rows = await prisma.bankAlert.findMany({
    where: { id: { in: ids }, connectionId: conn.id },
    select: { id: true, status: true },
  });
  const before = new Map(rows.map((r) => [r.id, r.status]));
  const results: BulkResult[] = [];
  const undo: Array<{ id: string; to: MoveTarget }> = [];
  const used = new Set<string>();
  let sent = 0;
  for (const id of ids) {
    const was = before.get(id);
    if (!was) {
      results.push({ id, ok: false, error: "Alert not found." });
      continue;
    }
    const undoTo: MoveTarget | null =
      was === BankAlertStatus.PENDING || was === BankAlertStatus.DUPLICATE || was === BankAlertStatus.UNPARSED ? was : null;
    if (action === "skip") {
      const ok = await skipAlert(id, conn.id, opts.reason ?? null);
      results.push(ok ? { id, ok } : { id, ok, error: "Already handled." });
      if (ok && undoTo) undo.push({ id, to: undoTo });
    } else if (action === "already") {
      const r = await markAlreadyRecorded(conn, id, "auto", used);
      results.push("error" in r ? { id, ok: false, error: r.error } : { id, ok: true, linked: r.linked });
      if (!("error" in r) && undoTo) undo.push({ id, to: undoTo });
    } else if (action === "resend") {
      if (!conn.telegramChatId) {
        results.push({ id, ok: false, error: "Telegram isn't connected." });
      } else if (was === BankAlertStatus.UNPARSED) {
        results.push({ id, ok: false, error: "An email that couldn't be read isn't sent to Telegram." });
      } else if (was !== BankAlertStatus.PENDING && was !== BankAlertStatus.DUPLICATE) {
        results.push({ id, ok: false, error: "Only alerts still waiting for a decision can be resent." });
      } else if (sent >= RESEND_MAX) {
        results.push({ id, ok: false, error: `At most ${RESEND_MAX} at a time.` });
      } else {
        if (sent > 0) await new Promise((r) => setTimeout(r, RESEND_GAP_MS));
        sent++;
        try {
          await resendAlert(id);
          results.push({ id, ok: true });
        } catch (e) {
          console.warn("[bank-alerts] resend failed", e);
          results.push({ id, ok: false, error: "Telegram didn't take it — try again in a minute." });
        }
      }
    } else {
      const r = await moveBack(conn, id, action === "undo" ? opts.to?.[id] : undefined);
      results.push("error" in r ? { id, ok: false, error: r.error } : { id, ok: true });
    }
  }
  return { results, undo };
}
