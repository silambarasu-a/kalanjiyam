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
  BankAlertStatus,
  MemberChargeStatus,
  MemberChargeType,
  type Prisma,
} from "@/generated/prisma/client";
import {
  canAccessRecord,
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
  sourceKeyOf,
  type BankCode,
  type Instrument,
  type ParsedTransaction,
} from "./parse";
import { allocateShares, parseReply, REPLY_HELP, type ReplyMember } from "./reply";
import { categoryLabel, matchCategory, matchContact, norm, type CategoryRow } from "./match";
import * as tg from "./telegram";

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

type Actor = {
  userId: string;
  userName: string;
  workspaceId: string;
  role: "OWNER" | "ADMIN" | "MEMBER" | "SUPER_ADMIN";
  farmEnabled: boolean;
  ownOnly: boolean;
  session: Parameters<typeof canAccessRecord>[0];
};

async function loadActor(conn: { userId: string; workspaceId: string }): Promise<Actor | null> {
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

type SourceOption = { key: string; label: string };

const CARD_INSTRUMENTS: Instrument[] = ["CREDIT_CARD", "DEBIT_CARD", "CARD"];

/**
 * Which account or card an alert came from: a remembered pick first, then
 * a card whose last4 matches, then an account whose name carries the
 * digits ("HDFC 8697"). Anything else is left for the user to pick.
 */
async function resolveSource(
  connectionId: string,
  actor: Actor,
  p: ParsedTransaction,
): Promise<{ accountId: string | null; cardId: string | null } | null> {
  const key = sourceKeyOf(p);
  const saved = await prisma.bankAlertSource.findUnique({
    where: { connectionId_sourceKey: { connectionId, sourceKey: key } },
    select: { accountId: true, cardId: true, card: { select: { accountId: true } } },
  });
  if (saved) {
    if (saved.cardId) return { cardId: saved.cardId, accountId: saved.card?.accountId ?? null };
    if (saved.accountId) return { accountId: saved.accountId, cardId: null };
  }
  if (!p.last4) return null;
  const visible = visibilityFilter(actor.session, actor.ownOnly);

  if (CARD_INSTRUMENTS.includes(p.instrument)) {
    const cards = await prisma.card.findMany({
      where: {
        workspaceId: actor.workspaceId,
        active: true,
        last4: { endsWith: p.last4 },
        ...(p.instrument === "CREDIT_CARD" ? { kind: "CREDIT" } : {}),
        ...(p.instrument === "DEBIT_CARD" ? { kind: "DEBIT" } : {}),
        ...visible,
      },
      select: { id: true, accountId: true },
      take: 2,
    });
    if (cards.length === 1) {
      await rememberSource(connectionId, key, { cardId: cards[0].id });
      return { cardId: cards[0].id, accountId: cards[0].accountId };
    }
  }
  if (p.instrument === "ACCOUNT" && p.last4.length >= 3) {
    const accounts = await prisma.account.findMany({
      where: {
        workspaceId: actor.workspaceId,
        active: true,
        kind: { in: ["BANK", "WALLET"] },
        name: { contains: p.last4 },
        ...visible,
      },
      select: { id: true },
      take: 2,
    });
    if (accounts.length === 1) {
      await rememberSource(connectionId, key, { accountId: accounts[0].id });
      return { accountId: accounts[0].id, cardId: null };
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
      select: { id: true, name: true, kind: true, last4: true },
      orderBy: { name: "asc" },
    }),
    prisma.account.findMany({
      where: { workspaceId: actor.workspaceId, active: true, kind: { in: ["BANK", "WALLET", "CASH"] }, ...visible },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);
  const cardOpts = cards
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

async function labelSourceOptions(keys: string[]): Promise<SourceOption[]> {
  const cardIds = keys.filter((k) => k.startsWith("card:")).map((k) => k.slice(5));
  const accountIds = keys.filter((k) => k.startsWith("account:")).map((k) => k.slice(8));
  const [cards, accounts] = await Promise.all([
    cardIds.length
      ? prisma.card.findMany({ where: { id: { in: cardIds } }, select: { id: true, name: true, last4: true } })
      : [],
    accountIds.length
      ? prisma.account.findMany({ where: { id: { in: accountIds } }, select: { id: true, name: true } })
      : [],
  ]);
  const names = new Map<string, string>([
    ...cards.map((c) => [`card:${c.id}`, `💳 ${c.name}${c.last4 ? ` ••${c.last4}` : ""}`] as const),
    ...accounts.map((a) => [`account:${a.id}`, `🏦 ${a.name}`] as const),
  ]);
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
  if (a.status === BankAlertStatus.PENDING) {
    const hint = hintFor(a, a.connection.user.name);
    if (hint) lines.push("", `<i>${esc(hint)}</i>`);
    if (!target) {
      lines.push("", "Pick the account below, then reply to this message with <code>title | description | members</code>.");
      const opts = await labelSourceOptions(a.sourceOptions);
      for (let i = 0; i < opts.length; i += 2) {
        keyboard.push(
          opts.slice(i, i + 2).map((o, j) => ({ text: o.label.slice(0, 40), callback_data: `src:${a.id}:${i + j}` })),
        );
      }
    } else {
      lines.push("", "Reply with <code>title | description | members</code> · /help");
    }
    keyboard.push([{ text: "⏭ Skip", callback_data: `sk:${a.id}` }]);
  } else if (a.status === BankAlertStatus.RECORDED && a.transaction) {
    const t = a.transaction;
    const cat = t.category
      ? categoryLabel({ id: "", name: t.category.name, parentName: t.category.parent?.name ?? null })
      : "no category";
    lines.push("", `✅ <b>Recorded</b> · ${esc(cat)} · “${esc(t.description)}”`);
    if (t.splits.length) lines.push(`👥 ${splitSummary(t.splits)}`);
  } else if (a.status === BankAlertStatus.RECORDED) {
    lines.push("", "✅ Recorded (the transaction has since been deleted)");
  } else if (a.status === BankAlertStatus.SKIPPED) {
    lines.push("", "⏭ Skipped");
  } else if (a.status === BankAlertStatus.DUPLICATE) {
    lines.push("", `🔁 ${esc(a.note ?? "Looks already recorded")}`);
    keyboard.push([
      { text: "📝 Record anyway", callback_data: `rec:${a.id}` },
      { text: "👍 OK", callback_data: `ok:${a.id}` },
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
      select: { id: true },
    });
    if (seen) {
      results.push({ messageId: msg.messageId, status: "ALREADY_SEEN", alertId: seen.id });
      continue;
    }
    const parsed = parseAlert(msg);
    const result = await storeAlert(conn, actor, msg, parsed).catch(async (e) => {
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

async function storeAlert(
  conn: { id: string; workspaceId: string; telegramChatId: string | null },
  actor: Actor,
  msg: IngestMessage,
  parsed: ReturnType<typeof parseAlert>,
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
  const duplicate = target ? await findDuplicate(conn.workspaceId, target, parsed) : null;
  const options = target ? [] : (await sourceOptionsFor(actor, parsed.instrument)).map((o) => o.key);

  const row = await prisma.bankAlert.create({
    data: {
      ...base,
      status: duplicate ? BankAlertStatus.DUPLICATE : BankAlertStatus.PENDING,
      note: duplicate,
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
    },
  });
  try {
    await pushAlert(row.id);
  } catch (e) {
    // The alert is safe in the DB; /pending or the Settings page resends it.
    console.warn("[bank-alerts] telegram send failed", e);
  }
  return { messageId: msg.messageId, status: row.status, alertId: row.id, note: duplicate ?? undefined };
}

// ── recording ────────────────────────────────────────────────────────────

class ReplyError extends Error {}

async function categoriesFor(actor: Actor, type: "EXPENSE" | "INCOME"): Promise<CategoryRow[]> {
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
    select: { id: true, name: true, parent: { select: { name: true } } },
  });
  return rows.map((r) => ({ id: r.id, name: r.name, parentName: r.parent?.name ?? null }));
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

async function recordFromReply(
  conn: { id: string; userId: string; workspaceId: string; telegramChatId: string | null },
  alertId: string,
  reply: { title: string; description: string; members: ReplyMember[] },
): Promise<{ html: string; keyboard?: tg.Keyboard }> {
  const actor = await loadActor(conn);
  if (!actor) throw new ReplyError("You can no longer record transactions in this workspace.");
  const alert = await prisma.bankAlert.findUnique({ where: { id: alertId } });
  if (!alert || alert.connectionId !== conn.id) throw new ReplyError("Alert not found.");
  if (alert.status === BankAlertStatus.DUPLICATE) {
    throw new ReplyError(`${alert.note ?? "This looks already recorded"}. Tap “Record anyway” on the alert first if it's a different one.`);
  }
  if (alert.status !== BankAlertStatus.PENDING) throw new ReplyError("This alert has already been handled.");
  if (!alert.accountId && !alert.cardId) throw new ReplyError("Pick the account for this alert first (buttons on the alert).");
  if (alert.amount == null || !alert.direction) throw new ReplyError("This alert has no amount.");

  const amount = Number(alert.amount);
  const type = alert.direction === "DEBIT" ? "EXPENSE" : "INCOME";

  // Same access rules as POST /api/transactions: the card or account must
  // be in this workspace and visible to the user.
  let accountId = alert.accountId;
  let cardKind: "DEBIT" | "CREDIT" | null = null;
  if (alert.cardId) {
    const card = await prisma.card.findUnique({
      where: { id: alert.cardId },
      select: { workspaceId: true, accountId: true, kind: true, ownerUserId: true, sharedWithUserIds: true },
    });
    if (!card || card.workspaceId !== actor.workspaceId) throw new ReplyError("That card no longer exists.");
    if (!canAccessRecord(actor.session, card)) throw new ReplyError("You don't have access to that card.");
    accountId = card.accountId ?? accountId;
    cardKind = card.kind;
  }
  if (accountId) {
    const account = await prisma.account.findUnique({
      where: { id: accountId },
      select: { workspaceId: true, kind: true, currency: true, ownerUserId: true, sharedWithUserIds: true },
    });
    if (!account || account.workspaceId !== actor.workspaceId) throw new ReplyError("That account no longer exists.");
    if (!canAccessRecord(actor.session, account)) throw new ReplyError("You don't have access to that account.");
    if (account.kind === "BROKERAGE") throw new ReplyError("Brokerage wallets take trades and transfers only — record this one in the app.");
  }

  if (type === "INCOME" && reply.members.length > 0) {
    throw new ReplyError(
      "Members can only be split on a debit. Reply with just <code>title | description</code>, or Skip and record it in the app (e.g. as money a contact paid back).",
    );
  }

  // Category from the title.
  let category: CategoryRow | null = null;
  let suggestions: CategoryRow[] = [];
  if (reply.title) {
    const rows = await categoriesFor(actor, type);
    const m = matchCategory(reply.title, rows);
    if (m.kind === "MATCH") category = m.category;
    else suggestions = m.suggestions;
  }
  if (category && actor.farmEnabled && type === "EXPENSE" && category.name.toLowerCase() === "wage") {
    throw new ReplyError("Wages are paid against a worker — record this one from the Wages page.");
  }

  const splits = type === "EXPENSE" ? await resolveMembers(actor, amount, reply.members) : [];
  // A masked UPI id ("****9663@cub") says nothing; prefer the title then.
  const payee = alert.counterparty && !alert.counterparty.includes("*") ? alert.counterparty : null;
  const description = (
    reply.description ||
    (category ? payee : null) ||
    reply.title ||
    payee ||
    alert.counterparty ||
    "Bank alert"
  ).slice(0, 200);
  const isSingle = splits.length === 1;
  const chargeType: MemberChargeType =
    splits.length === 0
      ? MemberChargeType.NONE
      : splits.some((s) => s.isRecoverable)
        ? MemberChargeType.RECOVERABLE
        : MemberChargeType.GIFT;
  const date = alert.occurredOn ?? ymdToDate(istDate(alert.receivedAt.toISOString()));

  await prisma.$transaction(async (tx) => {
    // Claim the alert first: a webhook retry or a second tap must not
    // record the same money twice.
    const claimed = await tx.bankAlert.updateMany({
      where: { id: alert.id, status: BankAlertStatus.PENDING },
      data: { status: BankAlertStatus.RECORDED },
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
        description,
        date,
        categoryId: category?.id ?? null,
        accountId,
        cardId: alert.cardId,
        beneficiaryContactId: isSingle ? splits[0].contactId : null,
        memberChargeType: chargeType,
        goldForm: category?.name.toLowerCase() === "gold/jewellery" && type === "EXPENSE" ? "ORNAMENT" : null,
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
      data: { transactionId: txn.id, categoryOptions: suggestions.map((c) => c.id), note: null },
    });
  });

  await pushAlert(alert.id).catch((e) => console.warn("[bank-alerts] refresh failed", e));

  const parts = [`✅ Recorded ${inr(amount)} · ${category ? esc(categoryLabel(category)) : "no category"} · “${esc(description)}”`];
  if (splits.length) {
    const names = await prisma.contact.findMany({
      where: { id: { in: splits.map((s) => s.contactId) } },
      select: { id: true, name: true },
    });
    const byId = new Map(names.map((n) => [n.id, n.name]));
    parts.push(
      `👥 ${splitSummary(splits.map((s) => ({ ...s, contact: { name: byId.get(s.contactId) ?? "?" } })))}`,
    );
  }
  let keyboard: tg.Keyboard | undefined;
  if (reply.title && !category) {
    parts.push(
      suggestions.length
        ? `No single category matched “${esc(reply.title)}” — tap one to set it:`
        : `No category matched “${esc(reply.title)}”, so it's uncategorised. Set it in the app.`,
    );
    if (suggestions.length) {
      keyboard = [];
      for (let i = 0; i < suggestions.length; i += 2) {
        keyboard.push(
          suggestions.slice(i, i + 2).map((c, j) => ({
            text: `🏷 ${categoryLabel(c)}`.slice(0, 40),
            callback_data: `cat:${alert.id}:${i + j}`,
          })),
        );
      }
    }
  }
  return { html: parts.join("\n"), keyboard };
}

// ── skip / source / category actions (shared by Telegram and the app) ───

export async function skipAlert(alertId: string, connectionId: string): Promise<boolean> {
  const r = await prisma.bankAlert.updateMany({
    where: {
      id: alertId,
      connectionId,
      status: { in: [BankAlertStatus.PENDING, BankAlertStatus.DUPLICATE, BankAlertStatus.UNPARSED] },
    },
    data: { status: BankAlertStatus.SKIPPED },
  });
  if (r.count === 1) await pushAlert(alertId).catch((e) => console.warn("[bank-alerts] refresh failed", e));
  return r.count === 1;
}

export async function resendAlert(alertId: string): Promise<void> {
  await pushAlert(alertId, { forceNew: true });
}

async function pickSource(
  conn: { id: string; userId: string; workspaceId: string },
  alertId: string,
  index: number,
): Promise<string> {
  const actor = await loadActor(conn);
  if (!actor) return "You can no longer record transactions here.";
  const alert = await prisma.bankAlert.findUnique({ where: { id: alertId } });
  if (!alert || alert.connectionId !== conn.id || alert.status !== BankAlertStatus.PENDING) return "Already handled.";
  const key = alert.sourceOptions[index];
  if (!key) return "That option is gone — send /pending to refresh.";
  let target: { accountId: string | null; cardId: string | null };
  if (key.startsWith("card:")) {
    const card = await prisma.card.findUnique({
      where: { id: key.slice(5) },
      select: { id: true, workspaceId: true, accountId: true, ownerUserId: true, sharedWithUserIds: true },
    });
    if (!card || card.workspaceId !== actor.workspaceId || !canAccessRecord(actor.session, card)) return "Card not found.";
    target = { cardId: card.id, accountId: card.accountId };
    if (alert.sourceKey) await rememberSource(conn.id, alert.sourceKey, { cardId: card.id });
  } else {
    const account = await prisma.account.findUnique({
      where: { id: key.slice(8) },
      select: { id: true, workspaceId: true, ownerUserId: true, sharedWithUserIds: true },
    });
    if (!account || account.workspaceId !== actor.workspaceId || !canAccessRecord(actor.session, account)) return "Account not found.";
    target = { accountId: account.id, cardId: null };
    if (alert.sourceKey) await rememberSource(conn.id, alert.sourceKey, { accountId: account.id });
  }
  const p = {
    amount: Number(alert.amount),
    direction: alert.direction!,
    occurredOn: alert.occurredOn?.toISOString().slice(0, 10) ?? null,
  } as ParsedTransaction;
  const duplicate = await findDuplicate(actor.workspaceId, target, p);
  await prisma.bankAlert.update({
    where: { id: alert.id },
    data: {
      ...target,
      sourceOptions: [],
      ...(duplicate ? { status: BankAlertStatus.DUPLICATE, note: duplicate } : {}),
    },
  });
  await pushAlert(alert.id);

  // Later alerts from the same source are already waiting on this answer.
  if (alert.sourceKey) {
    const siblings = await prisma.bankAlert.findMany({
      where: {
        connectionId: conn.id,
        sourceKey: alert.sourceKey,
        status: BankAlertStatus.PENDING,
        accountId: null,
        cardId: null,
        id: { not: alert.id },
      },
      select: { id: true, amount: true, direction: true, occurredOn: true },
    });
    for (const s of siblings) {
      const dup = await findDuplicate(actor.workspaceId, target, {
        amount: Number(s.amount),
        direction: s.direction!,
        occurredOn: s.occurredOn?.toISOString().slice(0, 10) ?? null,
      } as ParsedTransaction);
      await prisma.bankAlert.update({
        where: { id: s.id },
        data: {
          ...target,
          sourceOptions: [],
          ...(dup ? { status: BankAlertStatus.DUPLICATE, note: dup } : {}),
        },
      });
      await pushAlert(s.id).catch(() => {});
    }
  }
  return "Saved — alerts from this source will use it from now on.";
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
    toast = "Left as is";
    const a = await loadAlert(alertId);
    if (a && cq.message && chatId) {
      const view = await renderAlert(a);
      await tg.editMessage(chatId, cq.message.message_id, view.html, []).catch(() => {});
    }
  }
  await tg.answerCallback(cq.id, toast.slice(0, 190));
}
