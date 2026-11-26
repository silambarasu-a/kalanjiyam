"use client";

/**
 * The bot's "📝 Fill in" Mini App: a bank alert as the website's expense /
 * income form — amount, date, pay-from, category, description and split —
 * filled in from the alert (and from the last time this payee was recorded),
 * to check, edit and save. Opened inside Telegram, so there is no login —
 * every request carries Telegram's signed launch data (initData), which the
 * API checks against the bot token.
 */
import Script from "next/script";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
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

type TgWebApp = {
  initData: string;
  ready(): void;
  expand(): void;
  close(): void;
};
declare global {
  interface Window {
    Telegram?: { WebApp?: TgWebApp };
  }
}

type View = {
  alert: {
    id: string;
    status: "PENDING" | "RECORDED" | "SKIPPED" | "IGNORED" | "DUPLICATE" | "UNPARSED";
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
  prefill: { categoryId: string | null; description: string; note: string | null };
  sources: Array<{ key: string; label: string; group?: string }>;
  categories: CategoryRow[];
  contacts: Array<{ id: string; name: string; favorite: boolean }>;
};

const INIT_KEY = "kalanjiyam:tg-init-data";

/** Telegram passes the launch data in the URL hash; its script exposes it too. */
function readInitData(): string {
  const fromScript = window.Telegram?.WebApp?.initData;
  if (fromScript) return fromScript;
  const fromHash = new URLSearchParams(window.location.hash.slice(1)).get("tgWebAppData");
  if (fromHash) {
    sessionStorage.setItem(INIT_KEY, fromHash);
    return fromHash;
  }
  return sessionStorage.getItem(INIT_KEY) ?? "";
}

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

function closeSoon() {
  setTimeout(() => window.Telegram?.WebApp?.close(), 900);
}

function AlertForm() {
  const id = useSearchParams().get("id") ?? "";
  const [initData, setInitData] = useState("");
  const [view, setView] = useState<View | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState("");
  const [source, setSource] = useState("");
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
    async (data: string, fill: boolean) => {
      const res = await fetch(`/api/tg/alerts/${id}`, { headers: { "x-telegram-init-data": data } });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLoadError(body.error ?? "Couldn't load this alert");
        return;
      }
      const v = body as View;
      setView(v);
      if (!fill) return;
      setAmount(v.alert.amount == null ? "" : String(v.alert.amount));
      setDate(v.alert.date);
      setSource(v.alert.source ?? "");
      setCategoryId(v.prefill.categoryId ?? "");
      setDescription(v.prefill.description);
    },
    [id],
  );

  useEffect(() => {
    const data = readInitData();
    window.Telegram?.WebApp?.ready();
    window.Telegram?.WebApp?.expand();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initData only exists in the browser
    setInitData(data);
    if (!data) {
      setLoadError("Open this from the bot's 📝 Fill in button in Telegram.");
      return;
    }
    void load(data, true);
  }, [load]);

  const amtNum = Number(amount) || 0;
  const shownSplits = splitMode === "equal" ? recalcEqual(splits, amtNum) : splits;
  const sourceGroups = useMemo<NativeSelectGroup[]>(() => {
    const out = new Map<string, NativeSelectGroup>();
    for (const s of view?.sources ?? []) {
      const label = s.group ?? "Other";
      if (!out.has(label)) out.set(label, { label, options: [] });
      out.get(label)!.options.push({ value: s.key, label: s.label });
    }
    return [...out.values()];
  }, [view]);

  async function submit(action: "record" | "skip") {
    if (!view) return;
    setError(null);
    if (action === "record") {
      if (!(amtNum > 0)) return setError("Enter an amount more than ₹0.");
      if (!date) return setError("Pick a date.");
      if (!source) {
        return setError(view.alert.type === "INCOME" ? "Pick where the money came in." : "Pick what it was paid from.");
      }
    }
    setBusy(true);
    try {
      const ready = shownSplits.filter((s) => s.contactId && s.amount > 0);
      const res = await fetch(`/api/tg/alerts/${id}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-init-data": initData },
        body: JSON.stringify(
          action === "skip"
            ? { action }
            : {
                action,
                source,
                amount: amtNum,
                date,
                categoryId: categoryId || null,
                description,
                splits: ready.map((s) => ({ contactId: s.contactId, amount: s.amount, isRecoverable: s.isRecoverable })),
                recordAnyway,
              },
        ),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Couldn't save");
        // A source change can turn up a duplicate: reload to show it.
        if (res.status === 409) await load(initData, false);
        return;
      }
      setDone(action === "skip" ? "⏭ Skipped" : "✅ Recorded");
      closeSoon();
    } finally {
      setBusy(false);
    }
  }

  if (loadError) {
    return <p className="p-6 text-center text-sm text-muted-foreground">{loadError}</p>;
  }
  if (!view) {
    return <p className="p-6 text-center text-sm text-muted-foreground">Loading…</p>;
  }

  const a = view.alert;
  const isIncome = a.type === "INCOME";
  // What the bank said — the fields below are what gets recorded.
  const head = (
    <div className="space-y-0.5 rounded-md border bg-muted/40 px-3 py-2">
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground">
        {isIncome ? (a.isRefund ? "Refund" : "Credit") : "Debit"} · {dayLabel(a.date)}
        {a.channel ? ` · ${a.channel}` : ""}
      </div>
      <div className="text-sm">
        <span className={`font-semibold tabular-nums ${isIncome ? "text-emerald-600 dark:text-emerald-400" : ""}`}>
          {a.amount == null ? "—" : money(a.amount)}
        </span>
        {a.counterparty ? ` ${isIncome ? "from" : "to"} ${a.counterparty}` : ""}
      </div>
      <div className="text-xs text-muted-foreground">{a.sourceLabel}</div>
    </div>
  );

  if (done || (a.status !== "PENDING" && a.status !== "DUPLICATE")) {
    return (
      <div className="mx-auto max-w-md space-y-6 p-5">
        {head}
        <p className="text-base font-medium">
          {done ??
            (a.status === "RECORDED"
              ? `✅ Recorded${a.recorded ? ` · ${a.recorded.category ?? "no category"} · “${a.recorded.description}”` : ""}`
              : a.status === "SKIPPED"
                ? "⏭ Skipped"
                : "Nothing to record for this one.")}
        </p>
        <Button variant="outline" className="w-full" onClick={() => window.Telegram?.WebApp?.close()}>
          Close
        </Button>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-md space-y-4 p-4 pb-10">
      <h1 className="text-lg font-semibold">{isIncome ? "Record income" : "Record expense"}</h1>
      {head}

      {a.status === "DUPLICATE" && (
        <label className="flex items-start gap-2 rounded-md border border-sky-500/40 bg-sky-500/10 p-3 text-sm">
          <input type="checkbox" className="mt-0.5" checked={recordAnyway} onChange={(e) => setRecordAnyway(e.target.checked)} />
          <span>
            {a.note ?? "This looks already recorded."} <b>Record anyway</b> if it&apos;s a different transaction.
          </span>
        </label>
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
        <span className="text-xs font-medium">{isIncome ? "To account" : "Pay from"}</span>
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

      <label className="block">
        <span className="text-xs font-medium">Description</span>
        <Input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={200}
          placeholder={isIncome ? "What's it for?" : "What did you spend on?"}
        />
      </label>

      {!isIncome && (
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
              <button
                type="button"
                onClick={() => setSplits([])}
                className="text-xs text-muted-foreground hover:underline"
              >
                Clear splits
              </button>
            </>
          )}
        </div>
      )}

      {error && <p className="text-sm text-destructive">{error}</p>}

      <div className="flex gap-2">
        <Button className="flex-1" disabled={busy} onClick={() => submit("record")}>
          {busy ? "Saving…" : "Save"}
        </Button>
        <Button variant="outline" disabled={busy} onClick={() => submit("skip")}>
          Skip
        </Button>
      </div>
    </div>
  );
}

export default function TelegramAlertPage() {
  return (
    <>
      <Script
        src="https://telegram.org/js/telegram-web-app.js"
        strategy="afterInteractive"
        onLoad={() => {
          window.Telegram?.WebApp?.ready();
          window.Telegram?.WebApp?.expand();
        }}
      />
      <Suspense fallback={<p className="p-6 text-center text-sm text-muted-foreground">Loading…</p>}>
        <AlertForm />
      </Suspense>
    </>
  );
}
