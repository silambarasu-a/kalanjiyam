"use client";

/**
 * Record a bank alert: the website's expense / income form — amount, date,
 * pay-from, category, description, split — filled in from the alert, plus
 * "Record as" for money that isn't spending: a transfer between your own
 * accounts or with a contact (lent, borrowed, paid back), or a credit card
 * bill paid from a bank account. Used inside Telegram (the Fill-in Mini App)
 * and in the bank-alerts page's drawer; the caller supplies `request`, which
 * knows how to reach the API from there.
 *
 * The account pickers are the app's own (buildFundingSourceGroups): each row
 * shows its balance or available limit, and money can't go out of a row
 * that doesn't hold it — the server refuses it too.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { CategoryCombobox, type CategoryRow } from "@/components/categories/category-combobox";
import {
  TransactionSplitEditor,
  makeEmptySplit,
  recalcEqual,
  type SplitDraft,
  type SplitMode,
  type SplitUnit,
} from "@/components/transactions/split-rows";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AmountInput } from "@/components/ui/amount-input";
import { DateInput } from "@/components/ui/date-input";
import { NativeSelect, type NativeSelectGroup, type NativeSelectOption } from "@/components/ui/native-select";
import {
  buildFundingSourceGroups,
  parseFundingSource,
  type FundingAccount,
  type FundingCard,
  type FundingSourceKind,
} from "@/lib/funding-sources";
import { cn, formatINR } from "@/lib/utils";

type Kind = "expense" | "transfer" | "card" | "contact" | "invest";
type Purpose = "owed" | "settle" | "none";
type LeftoverKind = "OBLIGATION" | "GIFT" | "ADVANCE";

export type AlertFormView = {
  alert: {
    id: string;
    status: "PENDING" | "RECORDED" | "SKIPPED" | "IGNORED" | "DUPLICATE" | "UNPARSED" | "ALREADY_RECORDED";
    note: string | null;
    type: "EXPENSE" | "INCOME";
    isRefund: boolean;
    amount: number | null;
    /** YYYY-MM-DD */
    date: string;
    counterparty: string | null;
    channel: string | null;
    sourceLabel: string;
    source: string | null;
    sourceNote: string | null;
    recorded: { description: string; category: string | null } | null;
  };
  record: {
    defaultKind: Kind;
    suggestedTarget: string | null;
    cards: Array<{ id: string; label: string; due: number }>;
    canCardPay: boolean;
    suggestedContact: string | null;
    pair: { id: string; amount: number; label: string; accountKey: string | null } | null;
    /** A Coin mutual fund allotment. */
    invest: {
      fund: string;
      folio: string | null;
      nav: number;
      units: number;
      invested: number;
      stampDuty: number;
      total: number;
      holdings: Array<{ id: string; name: string; units: number; wallet: { id: string; name: string } | null }>;
      suggestedHolding: string | null;
      reminderDue: string | null;
      bankPair: { id: string; label: string; accountKey: string | null } | null;
    } | null;
  };
  prefill: { categoryId: string | null; description: string; note: string | null };
  funding: { accounts: FundingAccount[]; cards: FundingCard[]; order: FundingSourceKind[] };
  categories: CategoryRow[];
  contacts: Array<{ id: string; name: string; favorite: boolean; owesMe: number; iOwe: number }>;
};

const ALL_SOURCE_KINDS: FundingSourceKind[] = ["BANK", "WALLET", "CASH", "DEBIT", "CREDIT"];
/** A card bill is paid from a bank account, wallet or cash — never another card. */
const CARD_BILL_SOURCE_KINDS: FundingSourceKind[] = ["BANK", "WALLET", "CASH", "DEBIT"];
const TARGET_KINDS: FundingSourceKind[] = ["BANK", "WALLET", "CASH"];
/** A fund not held in a brokerage is paid from a bank account, wallet or cash. */
const INVEST_SOURCE_KINDS: FundingSourceKind[] = ["BANK", "WALLET", "CASH"];

function money(n: number) {
  return `₹${n.toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function dayLabel(ymd: string) {
  return new Date(`${ymd}T00:00:00Z`).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** What a picked account or card has to spend, and the account its money moves through. */
function fundsOf(
  key: string,
  funding: AlertFormView["funding"],
): { label: string; accountId: string | null; available: number | null; limit: boolean } | null {
  const ref = parseFundingSource(key);
  if (!ref) return null;
  if (ref.kind === "account") {
    const a = funding.accounts.find((x) => x.id === ref.id);
    return a ? { label: a.name, accountId: a.id, available: a.balance, limit: false } : null;
  }
  if (ref.kind === "card") {
    const c = funding.cards.find((x) => x.id === ref.id);
    if (!c) return null;
    return {
      label: `${c.name}${c.last4 ? ` ••${c.last4}` : ""}`,
      accountId: c.accountId,
      available: c.availableLimit,
      limit: c.kind === "CREDIT",
    };
  }
  return null;
}

export function AlertRecordForm({
  alertId,
  request,
  onDone,
  onClose,
  showTitle = true,
}: {
  alertId: string;
  request: (method: "GET" | "POST", body?: unknown) => Promise<Response>;
  /** Called after a save or skip, with what happened. */
  onDone?: (message: string, status: string) => void;
  /** The finished view's Close button (Telegram closes its window). */
  onClose?: () => void;
  showTitle?: boolean;
}) {
  const [view, setView] = useState<AlertFormView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [kind, setKind] = useState<Kind>("expense");
  /** Which half of "Transfer" was last open, so the kind button returns to it. */
  const [transferWith, setTransferWith] = useState<"transfer" | "contact">("transfer");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState("");
  const [source, setSource] = useState("");
  const [other, setOther] = useState("");
  const [cardId, setCardId] = useState("");
  const [closePair, setClosePair] = useState(true);
  const [contactId, setContactId] = useState("");
  const [purpose, setPurpose] = useState<Purpose | "">("");
  const [leftoverKind, setLeftoverKind] = useState<LeftoverKind | "">("");
  const [holdingId, setHoldingId] = useState("");
  const [units, setUnits] = useState("");
  const [nav, setNav] = useState("");
  const [closeBank, setCloseBank] = useState(true);
  const [categoryId, setCategoryId] = useState("");
  const [description, setDescription] = useState("");
  const [splits, setSplits] = useState<SplitDraft[]>([]);
  const [splitMode, setSplitMode] = useState<SplitMode>("equal");
  const [splitUnit, setSplitUnit] = useState<SplitUnit>("amount");
  const [recordAnyway, setRecordAnyway] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  /** What a contact pick starts as: paying down what's owed that way, if anything is. */
  const purposeFor = useCallback((v: AlertFormView | null, id: string): Purpose | "" => {
    const c = v?.contacts.find((x) => x.id === id);
    if (!c || !v) return "";
    const owedThisWay = v.alert.type === "INCOME" ? c.owesMe : c.iOwe;
    return owedThisWay > 0.005 ? "settle" : "";
  }, []);

  /** `fill` puts the alert's values in the fields — on open only, so a reload keeps edits. */
  const load = useCallback(
    async (fill: boolean) => {
      const res = await request("GET");
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLoadError(body.error ?? "Couldn't load this alert");
        return;
      }
      const v = body as AlertFormView;
      setView(v);
      if (!fill) return;
      setKind(v.record.defaultKind);
      setTransferWith(v.record.defaultKind === "contact" ? "contact" : "transfer");
      setAmount(v.alert.amount == null ? "" : String(v.alert.amount));
      setDate(v.alert.date);
      setSource(v.alert.source ?? "");
      setOther(v.record.suggestedTarget ?? "");
      setCardId(v.record.cards.length === 1 ? v.record.cards[0].id : "");
      setContactId(v.record.suggestedContact ?? "");
      setPurpose(v.record.suggestedContact ? purposeFor(v, v.record.suggestedContact) : "");
      setCategoryId(v.prefill.categoryId ?? "");
      setDescription(v.record.defaultKind === "expense" ? v.prefill.description : "");
      const inv = v.record.invest;
      if (inv) {
        setHoldingId(inv.suggestedHolding ?? "new");
        setUnits(String(inv.units));
        setNav(String(inv.nav));
        // A fund held in a brokerage is bought from its wallet; otherwise the
        // bank debit for the same money says which account paid.
        const held = inv.holdings.find((h) => h.id === inv.suggestedHolding);
        if (held?.wallet) setSource(`account:${held.wallet.id}`);
        else if (!v.alert.source && inv.bankPair?.accountKey) setSource(inv.bankPair.accountKey);
      }
    },
    [request, purposeFor],
  );

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loading the alert on open
    void load(true);
  }, [load, alertId]);

  const amtNum = Number(amount) || 0;
  const isIncome = view?.alert.type === "INCOME";
  const shownSplits = splitMode === "equal" ? recalcEqual(splits, amtNum) : splits;
  const funding = view?.funding;

  // Money leaves the alert's own account on every debit; on a credit it
  // leaves the transfer's other account instead.
  const sourceGroups = useMemo<NativeSelectGroup[]>(
    () =>
      funding
        ? buildFundingSourceGroups({
            accounts: funding.accounts,
            cards: funding.cards,
            order: funding.order,
            kinds: kind === "card" ? CARD_BILL_SOURCE_KINDS : kind === "invest" ? INVEST_SOURCE_KINDS : ALL_SOURCE_KINDS,
            amount: amtNum,
            direction: isIncome ? "in" : "out",
          })
        : [],
    [funding, kind, amtNum, isIncome],
  );
  const targetGroups = useMemo<NativeSelectGroup[]>(() => {
    if (!funding) return [];
    const ownAccountId = fundsOf(source, funding)?.accountId ?? null;
    const groups = buildFundingSourceGroups({
      accounts: funding.accounts,
      order: funding.order,
      kinds: TARGET_KINDS,
      amount: amtNum,
      direction: isIncome ? "out" : "in",
      excludeAccountIds: ownAccountId ? [ownAccountId] : [],
    });
    // Brokerage wallets aren't funding sources in the app's pickers, but money
    // does move to and from them — a broker top-up, a withdrawal.
    const brokers: NativeSelectOption[] = funding.accounts
      .filter((a) => a.kind === "BROKERAGE" && a.id !== ownAccountId)
      .map((a) => ({
        value: `account:${a.id}`,
        label: a.name,
        hint: formatINR(a.balance),
        disabled: !!isIncome && amtNum > a.balance + 0.005,
      }));
    return brokers.length ? [...groups, { label: "Brokerage wallets", options: brokers }] : groups;
  }, [funding, source, amtNum, isIncome]);
  const cardOptions = useMemo<NativeSelectOption[]>(
    () =>
      (view?.record.cards ?? []).map((c) => ({
        value: c.id,
        label: c.label,
        hint: c.due > 0.005 ? `${formatINR(c.due)} due` : "nothing due",
      })),
    [view],
  );
  const contactOptions = useMemo<NativeSelectOption[]>(
    () =>
      (view?.contacts ?? []).map((c) => {
        const bits = [
          c.owesMe > 0.005 ? `owes you ${formatINR(c.owesMe)}` : null,
          c.iOwe > 0.005 ? `you owe ${formatINR(c.iOwe)}` : null,
        ].filter(Boolean);
        return { value: c.id, label: c.name, favorite: c.favorite, hint: bits.join(" · ") || undefined };
      }),
    [view],
  );

  if (loadError) return <p className="p-6 text-center text-sm text-muted-foreground">{loadError}</p>;
  if (!view || !funding) return <p className="p-6 text-center text-sm text-muted-foreground">Loading…</p>;

  const a = view.alert;
  const own = fundsOf(source, funding);
  const pair = view.record.pair;
  const pairFits = !!pair && kind === "transfer" && !!pair.accountKey && pair.accountKey === other;
  const isTransfer = kind === "transfer" || kind === "contact";
  const contact = view.contacts.find((c) => c.id === contactId) ?? null;
  const owedThisWay = contact ? (isIncome ? contact.owesMe : contact.iOwe) : 0;
  const settleLeftover = kind === "contact" && purpose === "settle" ? round2(amtNum - owedThisWay) : 0;
  const needsLeftover = settleLeftover > 0.005 && owedThisWay > 0.005;
  const inv = view.record.invest;
  const held = inv?.holdings.find((h) => h.id === holdingId) ?? null;
  // A fund held in a brokerage is bought from that wallet and nowhere else.
  const walletLocked = kind === "invest" && !!held?.wallet;
  const holdingOptions: NativeSelectOption[] = inv
    ? [
        ...inv.holdings.map((h) => ({
          value: h.id,
          label: h.name,
          hint: `${h.units.toLocaleString("en-IN", { maximumFractionDigits: 3 })} units${h.wallet ? ` · ${h.wallet.name}` : ""}`,
        })),
        { value: "new", label: "＋ New holding", hint: "added with this purchase" },
      ]
    : [];

  // The side money leaves from, and whether it holds enough.
  const payer =
    kind === "transfer" && isIncome ? fundsOf(other, funding) : !isIncome ? own : null;
  const short =
    payer && payer.available != null && amtNum > payer.available + 0.005
      ? payer.limit
        ? `${payer.label} has ${money(Math.max(0, payer.available))} of its limit left — ${money(round2(amtNum - payer.available))} short.`
        : `${payer.label} has ${money(payer.available)} — ${money(round2(amtNum - payer.available))} short. Record the money that came into it first, or pick another account.`
      : null;

  const kinds: Array<{ key: Kind; label: string; hint: string }> = inv
    ? [{ key: "invest", label: "Mutual fund buy", hint: "Units into a holding" }]
    : [
        {
          key: "expense",
          label: isIncome ? "Income" : "Expense",
          hint: isIncome ? "Money you earned or got back" : "Spending, with a category",
        },
        {
          key: transferWith,
          label: isIncome ? "Transfer in" : "Transfer",
          hint: isIncome ? "From your account or a contact" : "To your account or a contact",
        },
        ...(view.record.canCardPay && view.record.cards.length
          ? [{ key: "card" as Kind, label: "Card bill payment", hint: "Pays a credit card's statement" }]
          : []),
      ];

  async function submit(action: "record" | "skip") {
    if (!view) return;
    setError(null);
    if (action === "record") {
      if (!(amtNum > 0)) return setError("Enter an amount more than ₹0.");
      if (!date) return setError("Pick a date.");
      if (!source) return setError(isIncome ? "Pick where the money came in." : "Pick what it was paid from.");
      if (own && !own.accountId) return setError(a.sourceNote ?? "That card isn't linked to an account — pick another.");
      if (kind === "transfer" && !other) {
        return setError(isIncome ? "Pick the account the money came from." : "Pick the account the money went to.");
      }
      if (kind === "card" && !cardId) return setError("Pick the credit card you paid.");
      if (kind === "contact") {
        if (!contactId) return setError(isIncome ? "Pick who sent it." : "Pick who you sent it to.");
        if (!purpose) return setError("Say what this money is.");
        if (needsLeftover && !leftoverKind) return setError(`Say what the extra ${money(settleLeftover)} is.`);
      }
      if (kind === "invest") {
        if (!holdingId) return setError("Pick the fund this went into.");
        if (!(Number(units) > 0) || !(Number(nav) > 0)) return setError("Enter the units and the NAV.");
      }
      if (short) return setError(short);
    }
    setBusy(true);
    try {
      const ready = shownSplits.filter((s) => s.contactId && s.amount > 0);
      const res = await request(
        "POST",
        action === "skip"
          ? { action }
          : {
              action,
              kind,
              source,
              amount: amtNum,
              date,
              description,
              recordAnyway,
              ...(kind === "expense"
                ? {
                    categoryId: categoryId || null,
                    splits: ready.map((s) => ({ contactId: s.contactId, amount: s.amount, isRecoverable: s.isRecoverable })),
                  }
                : { categoryId: null, splits: [] }),
              ...(kind === "transfer" ? { other, ...(pairFits && closePair ? { closePairId: pair!.id } : {}) } : {}),
              ...(kind === "card" ? { cardId } : {}),
              ...(kind === "contact"
                ? { contactId, purpose, ...(needsLeftover && leftoverKind ? { leftover: leftoverKind } : {}) }
                : {}),
              ...(kind === "invest"
                ? {
                    investmentId: holdingId,
                    units: Number(units),
                    price: Number(nav),
                    ...(inv?.bankPair && closeBank ? { closePairId: inv.bankPair.id } : {}),
                  }
                : {}),
            },
      );
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Couldn't save");
        // A change of account can turn up a duplicate: reload to show it.
        if (res.status === 409) await load(false);
        return;
      }
      const message = action === "skip" ? "Skipped" : (body.message ?? "Recorded");
      setDone(message);
      onDone?.(message, body.status ?? (action === "skip" ? "SKIPPED" : "RECORDED"));
    } finally {
      setBusy(false);
    }
  }

  // What the bank said — the fields below are what gets recorded.
  const head = (
    <div className="space-y-0.5 rounded-md border bg-muted/40 px-3 py-2">
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground">
        {isIncome ? (a.isRefund ? "Refund" : "Credit") : "Debit"} · {dayLabel(a.date)}
        {a.channel ? ` · ${a.channel}` : ""}
      </div>
      <div className="text-sm">
        <span className={cn("font-semibold tabular-nums", isIncome && "text-emerald-600 dark:text-emerald-400")}>
          {a.amount == null ? "—" : money(a.amount)}
        </span>
        {a.counterparty ? ` ${isIncome ? "from" : "to"} ${a.counterparty}` : ""}
      </div>
      <div className="text-xs text-muted-foreground">{a.sourceLabel}</div>
    </div>
  );

  if (done || (a.status !== "PENDING" && a.status !== "DUPLICATE")) {
    return (
      <div className="mx-auto w-full max-w-md space-y-6 p-4">
        {head}
        <p className="text-base font-medium">
          {done
            ? `${done === "Skipped" ? "⏭" : "✅"} ${done}`
            : a.status === "RECORDED"
              ? `✅ Recorded${a.recorded ? ` · ${a.recorded.category ?? "no category"} · “${a.recorded.description}”` : ""}`
              : a.status === "SKIPPED"
                ? "⏭ Skipped"
                : a.status === "ALREADY_RECORDED"
                  ? "☑️ Already recorded"
                  : "Nothing to record for this one."}
        </p>
        {onClose && (
          <Button variant="outline" className="w-full" onClick={onClose}>
            Close
          </Button>
        )}
      </div>
    );
  }

  const name = contact?.name ?? "them";
  const purposes: Array<{ key: Purpose; label: string; hint: string; disabled?: boolean }> = isIncome
    ? [
        {
          key: "settle",
          label: "Paying me back",
          hint:
            owedThisWay > 0.005
              ? `${name} owes you ${money(owedThisWay)} — clears it, oldest first`
              : `${name} doesn't owe you anything`,
          disabled: !!contact && owedThisWay <= 0.005,
        },
        { key: "owed", label: "Borrowed — I'll pay it back", hint: `Tracked as money you owe ${name}` },
        { key: "none", label: "Nothing owed", hint: "A gift, salary or reimbursement — nothing to pay back" },
      ]
    : [
        {
          key: "settle",
          label: "Paying back what I owe",
          hint:
            owedThisWay > 0.005
              ? `You owe ${name} ${money(owedThisWay)} — clears it, oldest first`
              : `You don't owe ${name} anything`,
          disabled: !!contact && owedThisWay <= 0.005,
        },
        { key: "owed", label: "Lent — they'll pay me back", hint: `Adds to what ${name} owes you` },
        { key: "none", label: "Nothing owed", hint: "Just money sent — no balance kept with them" },
      ];
  const leftoverOptions: Array<{ key: LeftoverKind; label: string; hint: string }> = [
    {
      key: "OBLIGATION",
      label: isIncome ? `You'll owe ${name} ${money(settleLeftover)}` : `${name} will owe you ${money(settleLeftover)}`,
      hint: "Recorded as a new obligation you can settle later",
    },
    { key: "GIFT", label: "Gift — nothing owed", hint: isIncome ? "Recorded as income from them" : "Recorded as money spent on them" },
    {
      key: "ADVANCE",
      label: "Hold as advance credit",
      hint: isIncome ? "Kept against their future charges" : "Credit sitting with them for your future dues",
    },
  ];

  const choice = (selected: boolean, disabled?: boolean) =>
    cn(
      "flex w-full flex-col items-start gap-0.5 rounded-xl border px-3 py-2 text-left transition-colors",
      selected ? "border-2 border-primary bg-primary/5 px-[11px] py-[7px]" : "hover:bg-accent",
      disabled && "cursor-not-allowed opacity-50 hover:bg-transparent",
    );

  return (
    <div className="mx-auto w-full max-w-md space-y-4 p-4 pb-8">
      {showTitle && (
        <h1 className="text-lg font-semibold">{inv ? "Record a purchase" : isIncome ? "Record income" : "Record expense"}</h1>
      )}
      {head}

      {a.status === "DUPLICATE" && (
        <label className="flex items-start gap-2 rounded-md border border-sky-500/40 bg-sky-500/10 p-3 text-sm">
          <input type="checkbox" className="mt-0.5" checked={recordAnyway} onChange={(e) => setRecordAnyway(e.target.checked)} />
          <span>
            {a.note ?? "This looks already recorded."} <b>Record anyway</b> if it&apos;s a different transaction.
          </span>
        </label>
      )}

      <fieldset className="space-y-2">
        <legend className="mb-2 text-xs font-medium">Record as</legend>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {kinds.map((k) => {
            const on = k.key === kind || (isTransfer && (k.key === "transfer" || k.key === "contact"));
            return (
              <button
                key={k.key}
                type="button"
                aria-pressed={on}
                onClick={() => setKind(k.key)}
                className={cn(
                  "flex min-h-14 flex-col items-start gap-0.5 rounded-xl border px-3 py-2 text-left transition-colors",
                  on ? "border-2 border-primary bg-primary/5 px-[11px] py-[7px]" : "hover:bg-accent",
                )}
              >
                <span className="text-sm font-semibold">{k.label}</span>
                <span className="text-[11px] text-muted-foreground">{k.hint}</span>
              </button>
            );
          })}
        </div>
        {isTransfer && (
          <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1" role="radiogroup" aria-label="Transfer with">
            {(
              [
                ["transfer", "Between my accounts"],
                ["contact", isIncome ? "From someone" : "To someone"],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={kind === k}
                onClick={() => {
                  setKind(k);
                  setTransferWith(k);
                }}
                className={cn(
                  "rounded-md px-2 py-1.5 text-xs font-medium transition-colors",
                  kind === k ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </fieldset>

      {kind === "invest" && inv && (
        <div className="space-y-3 rounded-xl border bg-muted/30 p-3">
          <div className="text-[11px] text-muted-foreground">
            Coin allotment{inv.folio ? ` · folio ${inv.folio}` : ""} · {money(inv.invested)} into units
            {inv.stampDuty ? ` + ${money(inv.stampDuty)} stamp duty` : ""}
          </div>
          <label className="block">
            <span className="text-xs font-medium">Holding</span>
            <div className="mt-1">
              <NativeSelect
                value={holdingId}
                onChange={(id) => {
                  setHoldingId(id);
                  const next = inv.holdings.find((h) => h.id === id);
                  if (next?.wallet) setSource(`account:${next.wallet.id}`);
                  else if (held?.wallet) setSource(inv.bankPair?.accountKey ?? a.source ?? "");
                }}
                options={holdingOptions}
                placeholder="Pick the fund"
                searchable
                searchPlaceholder="Search holdings…"
              />
            </div>
            {holdingId === "new" ? (
              <span className="mt-1 block text-[11px] text-muted-foreground">
                Added as a new mutual fund holding, valued from AMFI&apos;s NAV.
              </span>
            ) : holdingId && holdingId === inv.suggestedHolding && inv.reminderDue ? (
              <span className="mt-1 block text-[11px] text-muted-foreground">
                Clears the SIP instalment due {dayLabel(inv.reminderDue)}.
              </span>
            ) : null}
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="text-xs font-medium">Units</span>
              <Input inputMode="decimal" value={units} onChange={(e) => setUnits(e.target.value)} />
            </label>
            <label className="block">
              <span className="text-xs font-medium">NAV (₹)</span>
              <Input inputMode="decimal" value={nav} onChange={(e) => setNav(e.target.value)} />
            </label>
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3">
        <label className="block">
          <span className="text-xs font-medium">Amount (₹)</span>
          <AmountInput value={amount} onChange={setAmount} placeholder="0" />
        </label>
        <label className="block">
          <span className="text-xs font-medium">Date</span>
          <DateInput value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
      </div>

      <label className="block">
        <span className="text-xs font-medium">
          {isTransfer ? (isIncome ? "Received into" : "Sent from") : isIncome ? "To account" : "Pay from"}
        </span>
        <div className="mt-1">
          {walletLocked ? (
            <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
              {held!.wallet!.name}
              {own?.available != null && <span className="float-right text-muted-foreground">{formatINR(own.available)}</span>}
            </div>
          ) : (
            <NativeSelect
              value={source}
              onChange={setSource}
              options={sourceGroups}
              placeholder={kind === "invest" ? "Pick the account it was paid from" : "Pick an account or card"}
              searchable
              searchPlaceholder="Search accounts & cards…"
            />
          )}
        </div>
        {walletLocked ? (
          <span className="mt-1 block text-[11px] text-muted-foreground">The fund is held there, so it&apos;s bought from that wallet.</span>
        ) : a.sourceNote && !source ? (
          <span className="mt-1 block text-[11px] text-amber-600 dark:text-amber-400">{a.sourceNote}</span>
        ) : !a.source ? (
          <span className="mt-1 block text-[11px] text-muted-foreground">
            Remembered for {a.sourceLabel} — later alerts from it fill this in.
          </span>
        ) : null}
        {short && payer === own && <span className="mt-1 block text-[11px] text-destructive">{short}</span>}
      </label>

      {kind === "invest" && inv?.bankPair && (
        <label className="flex items-start gap-2 rounded-xl border border-sky-500/40 bg-sky-500/10 p-3 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 accent-[var(--primary)]"
            checked={closeBank}
            onChange={(e) => setCloseBank(e.target.checked)}
          />
          <span>
            <b>It&apos;s the same money as the bank alert</b> {inv.bankPair.label} — close that one too, so it isn&apos;t counted twice.
          </span>
        </label>
      )}

      {kind === "transfer" && (
        <div className="space-y-3">
          <label className="block">
            <span className="text-xs font-medium">{isIncome ? "From" : "To"}</span>
            <div className="mt-1">
              <NativeSelect
                value={other}
                onChange={setOther}
                options={targetGroups}
                placeholder="Pick the other account"
                searchable
                searchPlaceholder="Search accounts…"
              />
            </div>
            {short && payer !== own && <span className="mt-1 block text-[11px] text-destructive">{short}</span>}
          </label>
          {pairFits && (
            <label className="flex items-start gap-2 rounded-xl border border-sky-500/40 bg-sky-500/10 p-3 text-sm">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 accent-[var(--primary)]"
                checked={closePair}
                onChange={(e) => setClosePair(e.target.checked)}
              />
              <span>
                <b>Also close the other side.</b> {pair!.label} becomes “Recorded · transfer”, so it isn&apos;t counted twice.
              </span>
            </label>
          )}
          {pair && !pairFits && pair.accountKey && (
            <p className="text-[11px] text-muted-foreground">
              {pair.label} looks like the other side —{" "}
              <button type="button" className="underline" onClick={() => setOther(pair.accountKey!)}>
                use that account
              </button>
              .
            </p>
          )}
        </div>
      )}

      {kind === "contact" && (
        <div className="space-y-3">
          <label className="block">
            <span className="text-xs font-medium">{isIncome ? "From (person)" : "To (person)"}</span>
            <div className="mt-1">
              <NativeSelect
                value={contactId}
                onChange={(id) => {
                  setContactId(id);
                  setPurpose(purposeFor(view, id));
                  setLeftoverKind("");
                }}
                options={contactOptions}
                placeholder="Pick a contact"
                searchable
                searchPlaceholder="Search contacts…"
              />
            </div>
            {view.contacts.length === 0 && (
              <span className="mt-1 block text-[11px] text-muted-foreground">Add the person on the Contacts page first.</span>
            )}
          </label>
          {contact && (
            <fieldset className="space-y-2" role="radiogroup">
              <legend className="mb-1 text-xs font-medium">What is it?</legend>
              {purposes.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  role="radio"
                  aria-checked={purpose === p.key}
                  disabled={p.disabled}
                  onClick={() => setPurpose(p.key)}
                  className={choice(purpose === p.key, p.disabled)}
                >
                  <span className="text-sm font-semibold">{p.label}</span>
                  <span className="text-[11px] text-muted-foreground">{p.hint}</span>
                </button>
              ))}
            </fieldset>
          )}
          {contact && purpose === "settle" && owedThisWay > 0.005 && (
            <div className="space-y-2 rounded-xl border bg-muted/30 p-3 text-sm">
              {needsLeftover ? (
                <>
                  <p>
                    Clears all {money(owedThisWay)}. The extra <b>{money(settleLeftover)}</b> is:
                  </p>
                  <div className="space-y-2" role="radiogroup">
                    {leftoverOptions.map((o) => (
                      <button
                        key={o.key}
                        type="button"
                        role="radio"
                        aria-checked={leftoverKind === o.key}
                        onClick={() => setLeftoverKind(o.key)}
                        className={cn(choice(leftoverKind === o.key), "bg-background")}
                      >
                        <span className="text-sm font-medium">{o.label}</span>
                        <span className="text-[11px] text-muted-foreground">{o.hint}</span>
                      </button>
                    ))}
                  </div>
                </>
              ) : amtNum + 0.005 < owedThisWay ? (
                <p>
                  Clears {money(amtNum)} of the {money(owedThisWay)}, oldest first — {money(round2(owedThisWay - amtNum))} stays owed.
                </p>
              ) : (
                <p>Clears everything {isIncome ? `${name} owes you` : `you owe ${name}`}.</p>
              )}
            </div>
          )}
        </div>
      )}

      {kind === "card" && (
        <label className="block">
          <span className="text-xs font-medium">Card paid</span>
          <div className="mt-1">
            <NativeSelect value={cardId} onChange={setCardId} options={cardOptions} placeholder="Pick the credit card" />
          </div>
          <span className="mt-1 block text-[11px] text-muted-foreground">
            Pays the card&apos;s oldest unpaid statement, as paying from the card&apos;s page does.
          </span>
        </label>
      )}

      {kind === "expense" && (
        <div className="block">
          <span className="text-xs font-medium">Category</span>
          <div className="mt-1">
            <CategoryCombobox
              value={categoryId || null}
              onChange={setCategoryId}
              categories={view.categories}
              placeholder="— optional —"
            />
          </div>
          {view.prefill.note && categoryId === (view.prefill.categoryId ?? "") && (
            <span className="mt-1 block text-[11px] text-muted-foreground">{view.prefill.note}</span>
          )}
        </div>
      )}

      <label className="block">
        <span className="text-xs font-medium">{kind === "expense" ? "Description" : "Note (optional)"}</span>
        <Input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={200}
          placeholder={
            kind === "invest"
              ? "Optional — e.g. November SIP"
              : kind === "contact"
                ? "e.g. Rent share, hand loan"
                : kind !== "expense"
                  ? "e.g. Moved to savings"
                  : isIncome
                    ? "What's it for?"
                    : "What did you spend on?"
          }
        />
      </label>

      {kind === "expense" && !isIncome && (
        <div className="space-y-3 rounded-md border bg-card p-4">
          {splits.length === 0 ? (
            <button
              type="button"
              onClick={() => {
                setSplitMode("equal");
                setSplitUnit("amount");
                setSplits(recalcEqual([makeEmptySplit()], amtNum));
              }}
              className="w-full text-left text-sm font-medium hover:underline"
            >
              + Split this expense with contacts?
            </button>
          ) : (
            <>
              <TransactionSplitEditor
                totalAmount={amtNum}
                contacts={view.contacts}
                splits={shownSplits}
                autoFocus
                onChange={setSplits}
                mode={splitMode}
                onModeChange={setSplitMode}
                unit={splitUnit}
                onUnitChange={setSplitUnit}
              />
              <button type="button" onClick={() => setSplits([])} className="text-xs text-muted-foreground hover:underline">
                Clear splits
              </button>
            </>
          )}
        </div>
      )}

      {error && <p className="text-sm text-destructive">{error}</p>}

      <div className="flex gap-2">
        <Button className="flex-1" disabled={busy || !!short} onClick={() => submit("record")}>
          {busy
            ? "Saving…"
            : kind === "transfer"
              ? pairFits && closePair
                ? "Save transfer · closes 2 alerts"
                : "Save transfer"
              : kind === "card"
                ? "Save card payment"
                : kind === "invest"
                  ? "Save purchase"
                : kind === "contact"
                  ? purpose === "settle"
                    ? "Save repayment"
                    : purpose === "owed"
                      ? isIncome
                        ? "Save · you owe them"
                        : "Save · they owe you"
                      : "Save transfer"
                  : "Save"}
        </Button>
        <Button variant="outline" disabled={busy} onClick={() => submit("skip")}>
          Skip
        </Button>
      </div>
    </div>
  );
}
