"use client";

/**
 * Record a bank alert: the website's expense / income form — amount, date,
 * pay-from, category, description, split — filled in from the alert, plus
 * "Record as" for money that only moved between your own accounts: a
 * transfer, or a credit card bill paid from a bank account. Used inside
 * Telegram (the Fill-in Mini App) and in the bank-alerts page's drawer; the
 * caller supplies `request`, which knows how to reach the API from there.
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
import { NativeSelect, type NativeSelectGroup } from "@/components/ui/native-select";
import { cn } from "@/lib/utils";

type Kind = "expense" | "transfer" | "card";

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
    recorded: { description: string; category: string | null } | null;
  };
  record: {
    defaultKind: Kind;
    targets: Array<{ key: string; label: string; group: string }>;
    suggestedTarget: string | null;
    cards: Array<{ id: string; label: string }>;
    canCardPay: boolean;
    pair: { id: string; amount: number; label: string; accountKey: string | null } | null;
  };
  prefill: { categoryId: string | null; description: string; note: string | null };
  sources: Array<{ key: string; label: string; group?: string }>;
  categories: CategoryRow[];
  contacts: Array<{ id: string; name: string; favorite: boolean }>;
};

function money(n: number) {
  return `₹${n.toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function dayLabel(ymd: string) {
  return new Date(`${ymd}T00:00:00Z`).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

function grouped(rows: Array<{ key: string; label: string; group?: string }>): NativeSelectGroup[] {
  const out = new Map<string, NativeSelectGroup>();
  for (const s of rows) {
    const label = s.group ?? "Other";
    if (!out.has(label)) out.set(label, { label, options: [] });
    out.get(label)!.options.push({ value: s.key, label: s.label });
  }
  return [...out.values()];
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
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState("");
  const [source, setSource] = useState("");
  const [other, setOther] = useState("");
  const [cardId, setCardId] = useState("");
  const [closePair, setClosePair] = useState(true);
  const [categoryId, setCategoryId] = useState("");
  const [description, setDescription] = useState("");
  const [splits, setSplits] = useState<SplitDraft[]>([]);
  const [splitMode, setSplitMode] = useState<SplitMode>("equal");
  const [splitUnit, setSplitUnit] = useState<SplitUnit>("amount");
  const [recordAnyway, setRecordAnyway] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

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
      setAmount(v.alert.amount == null ? "" : String(v.alert.amount));
      setDate(v.alert.date);
      setSource(v.alert.source ?? "");
      setOther(v.record.suggestedTarget ?? "");
      setCardId(v.record.cards.length === 1 ? v.record.cards[0].id : "");
      setCategoryId(v.prefill.categoryId ?? "");
      setDescription(v.record.defaultKind === "expense" ? v.prefill.description : "");
    },
    [request],
  );

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loading the alert on open
    void load(true);
  }, [load, alertId]);

  const amtNum = Number(amount) || 0;
  const shownSplits = splitMode === "equal" ? recalcEqual(splits, amtNum) : splits;
  const sourceGroups = useMemo(() => grouped(view?.sources ?? []), [view]);
  const targetGroups = useMemo(() => grouped(view?.record.targets ?? []), [view]);
  const cardOptions = useMemo(
    () => (view?.record.cards ?? []).map((c) => ({ value: c.id, label: c.label })),
    [view],
  );

  if (loadError) return <p className="p-6 text-center text-sm text-muted-foreground">{loadError}</p>;
  if (!view) return <p className="p-6 text-center text-sm text-muted-foreground">Loading…</p>;

  const a = view.alert;
  const isIncome = a.type === "INCOME";
  const pair = view.record.pair;
  const pairFits = !!pair && kind === "transfer" && !!pair.accountKey && pair.accountKey === other;
  const kinds: Array<{ key: Kind; label: string; hint: string }> = [
    { key: "expense", label: isIncome ? "Income" : "Expense", hint: isIncome ? "Money you earned or got back" : "Spending, with a category" },
    {
      key: "transfer",
      label: isIncome ? "Transfer in" : "Transfer",
      hint: isIncome ? "From another of your accounts" : "To your bank, wallet, cash or broker",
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
      if (kind === "transfer" && !other) {
        return setError(isIncome ? "Pick the account the money came from." : "Pick the account the money went to.");
      }
      if (kind === "card" && !cardId) return setError("Pick the credit card you paid.");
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
      <div className="mx-auto max-w-md space-y-6 p-4">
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

  return (
    <div className="mx-auto max-w-md space-y-4 p-4 pb-8">
      {showTitle && <h1 className="text-lg font-semibold">{isIncome ? "Record income" : "Record expense"}</h1>}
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
          {kinds.map((k) => (
            <button
              key={k.key}
              type="button"
              aria-pressed={kind === k.key}
              onClick={() => setKind(k.key)}
              className={cn(
                "flex min-h-14 flex-col items-start gap-0.5 rounded-xl border px-3 py-2 text-left transition-colors",
                kind === k.key ? "border-2 border-primary bg-primary/5 px-[11px] py-[7px]" : "hover:bg-accent",
              )}
            >
              <span className="text-sm font-semibold">{k.label}</span>
              <span className="text-[11px] text-muted-foreground">{k.hint}</span>
            </button>
          ))}
        </div>
      </fieldset>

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
          {kind === "transfer" ? (isIncome ? "Received into" : "Sent from") : isIncome ? "To account" : "Pay from"}
        </span>
        <div className="mt-1">
          <NativeSelect
            value={source}
            onChange={setSource}
            options={sourceGroups}
            placeholder="Pick an account or card"
            searchable
            searchPlaceholder="Search accounts & cards…"
          />
        </div>
        {!a.source && (
          <span className="mt-1 block text-[11px] text-muted-foreground">
            Remembered for {a.sourceLabel} — later alerts from it fill this in.
          </span>
        )}
      </label>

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
          placeholder={kind !== "expense" ? "e.g. Moved to savings" : isIncome ? "What's it for?" : "What did you spend on?"}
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
        <Button className="flex-1" disabled={busy} onClick={() => submit("record")}>
          {busy
            ? "Saving…"
            : kind === "transfer"
              ? pairFits && closePair
                ? "Save transfer · closes 2 alerts"
                : "Save transfer"
              : kind === "card"
                ? "Save card payment"
                : "Save"}
        </Button>
        <Button variant="outline" disabled={busy} onClick={() => submit("skip")}>
          Skip
        </Button>
      </div>
    </div>
  );
}
