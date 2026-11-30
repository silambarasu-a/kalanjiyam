"use client";

/**
 * A new holding, described the way the transaction page's Invest tab does:
 * a stock found by name or ticker, or a fund found in AMFI's list (a SIP is
 * a fund bought every month), and the brokerage wallet it's kept in. Used
 * by the bank-alert form for a Coin allotment and for a debit recorded as
 * an investment; the searches go through the form's own API so they work
 * inside Telegram too.
 */
import { MfSearch } from "@/components/investments/mf-search";
import { SymbolSearch } from "@/components/investments/symbol-search";
import { NativeSelect } from "@/components/ui/native-select";
import type { MfSearchResult, SymbolSearchResult } from "@/lib/market-search";
import { cn, formatINR } from "@/lib/utils";

export type HoldingKind = "STOCK" | "MUTUAL_FUND" | "SIP";

export type NewHoldingDraft = {
  kind: HoldingKind;
  name: string;
  /** The AMFI scheme picked and the name it was picked as — typing over the name unlinks it. */
  scheme: { code: string; name: string } | null;
  /** A stock picked from the list (Yahoo symbol, e.g. INFY.NS) and its exchange. */
  symbol: string;
  exchange: string;
  /** A wallet id or "none"; null until changed — then the usual wallet. */
  walletId: string | null;
};

export const emptyDraft = (kind: HoldingKind): NewHoldingDraft => ({
  kind,
  name: "",
  scheme: null,
  symbol: "",
  exchange: "",
  walletId: null,
});

/** The scheme code to save: only while the name is still the one picked. */
export function draftSchemeCode(d: NewHoldingDraft): string | null {
  return d.kind !== "STOCK" && d.scheme && d.scheme.name === d.name ? d.scheme.code : null;
}

/** Why the draft can't be saved yet, or null. */
export function draftProblem(d: NewHoldingDraft): string | null {
  if (d.kind === "STOCK") {
    if (!d.symbol) return "Pick the stock from the list.";
    if (d.exchange !== "NSE" && d.exchange !== "BSE") {
      return "Only NSE and BSE stocks here — a US stock is bought in dollars, so record it from the Investments page.";
    }
    return null;
  }
  return d.name.trim().length < 2 ? "Search for the fund, or type its name." : null;
}

const KIND_LABEL: Record<HoldingKind, string> = { STOCK: "Stock", MUTUAL_FUND: "Mutual fund", SIP: "SIP" };

export function NewHoldingPanel({
  kinds,
  draft,
  onChange,
  wallets,
  walletId,
  sipNote,
  searchFund,
  searchStock,
}: {
  kinds: HoldingKind[];
  draft: NewHoldingDraft;
  onChange: (next: NewHoldingDraft) => void;
  wallets: Array<{ id: string; name: string; balance: number }>;
  /** The wallet in effect (the draft's, or the default), or "none". */
  walletId: string;
  /** What a SIP means here: the amount and next due date. */
  sipNote: string;
  searchFund: (q: string) => Promise<MfSearchResult[] | null>;
  searchStock: (q: string) => Promise<SymbolSearchResult[]>;
}) {
  const code = draftSchemeCode(draft);
  const problem = draft.kind === "STOCK" && draft.symbol ? draftProblem(draft) : null;
  return (
    <div className="mt-2 space-y-3 rounded-lg border bg-background p-3">
      {kinds.length > 1 && (
        <div className="grid gap-1 rounded-lg bg-muted p-1" style={{ gridTemplateColumns: `repeat(${kinds.length}, 1fr)` }} role="radiogroup" aria-label="Kind of holding">
          {kinds.map((k) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={draft.kind === k}
              onClick={() =>
                onChange(
                  // Funds and SIPs share the fund picked; a stock starts over.
                  (k === "STOCK") === (draft.kind === "STOCK") ? { ...draft, kind: k } : { ...emptyDraft(k), walletId: draft.walletId },
                )
              }
              className={cn(
                "rounded-md px-2 py-1.5 text-xs font-medium transition-colors",
                draft.kind === k ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {KIND_LABEL[k]}
            </button>
          ))}
        </div>
      )}

      {draft.kind === "STOCK" ? (
        <div className="block">
          <span className="text-xs font-medium">Stock</span>
          <div className="mt-1">
            <SymbolSearch
              value={draft.symbol}
              name={draft.name}
              showHint={false}
              placeholder="Search a company or ticker"
              search={searchStock}
              onChange={(symbol, name, exchange) => onChange({ ...draft, symbol, name: name.slice(0, 120), exchange })}
            />
          </div>
          {problem && <span className="mt-1 block text-[11px] text-destructive">{problem}</span>}
        </div>
      ) : (
        <div className="block">
          <span className="text-xs font-medium">Fund</span>
          <div className="mt-1">
            <MfSearch
              value={draft.name}
              schemeCode={code}
              placeholder="Search a fund or fund house"
              search={searchFund}
              onChange={(name, scheme) =>
                onChange({ ...draft, name, scheme: scheme ? { code: scheme.schemeCode, name } : draft.scheme })
              }
            />
          </div>
          <span className="mt-1 block text-[11px] text-muted-foreground">
            {code
              ? `AMFI scheme ${code} — valued at its latest NAV on the Investments page.`
              : "Pick it from the list to value it at AMFI's latest NAV, or keep your own name."}
          </span>
        </div>
      )}

      {wallets.length > 0 && (
        <div className="block">
          <span className="text-xs font-medium">Held in</span>
          <div className="mt-1">
            <NativeSelect
              value={walletId}
              onChange={(id) => onChange({ ...draft, walletId: id })}
              options={[
                { value: "none", label: "Not in a brokerage", hint: "paid from a bank account" },
                ...wallets.map((w) => ({ value: w.id, label: w.name, hint: formatINR(w.balance) })),
              ]}
            />
          </div>
        </div>
      )}

      {draft.kind === "SIP" && <p className="text-[11px] text-muted-foreground">{sipNote}</p>}
    </div>
  );
}
