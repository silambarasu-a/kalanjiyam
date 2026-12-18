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
 * that doesn't hold it — the server refuses it too. A vehicle expense picks
 * its vehicle (and a fuel fill its quantity and odometer) as the transaction
 * dialog does.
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
import { inVehicleCategoryTree } from "@/lib/vehicle-category";
import { inMedicalCategoryTree, purposeFromCategory, RECORD_KIND_LABEL, STAGE_LABEL, recordLabel, type HospitalizationStage, type MedicalRecordKind } from "@/lib/medical";
import { HospitalSelect, NEW_HOSPITAL, PurposeSelect, type HospitalLite, type NewHospitalDraft } from "@/components/medical/pickers";
import {
  MeterReadingsFields,
  readingsPayload,
  readingsProblem,
  type MeterReadingDraft,
} from "@/components/bills/meter-readings-fields";
import type { MfSearchResult, SymbolSearchResult } from "@/lib/market-search";
import {
  NewHoldingPanel,
  draftProblem,
  draftSchemeCode,
  emptyDraft,
  type HoldingKind,
  type NewHoldingDraft,
} from "./new-holding-panel";
import { cn, formatINR } from "@/lib/utils";

type Kind = "expense" | "transfer" | "card" | "contact" | "invest" | "bill";
type Purpose = "owed" | "settle" | "none";
type LeftoverKind = "OBLIGATION" | "GIFT" | "ADVANCE";

type HoldingRow = {
  id: string;
  name: string;
  kind: string;
  symbol: string | null;
  units: number;
  wallet: { id: string; name: string } | null;
};

type BillProvider = {
  id: string;
  name: string;
  connection: string | null;
  kindLabel: string;
  prepaid: boolean;
  advance: number;
  /** YYYY-MM-DD */
  validUntil: string | null;
  validityDays: number | null;
  lastRecharge: number | null;
  canRecharge: boolean;
  bills: Array<{ id: string; amount: number; billDate: string; dueDate: string; estimated: boolean; hasReadings: boolean }>;
  /** Postpaid electricity: the meter, and where its registers last stood. */
  meter: { netMetered: boolean; importFrom: number | null; exportFrom: number | null } | null;
};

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
    /**
     * Credit cards: `due` is everything owed on the card; `bill` the bill a
     * payment goes against (the card page's amount due), when there is one.
     */
    cards: Array<{
      id: string;
      label: string;
      due: number;
      bill: { due: number; total: number | null; dueDate: string | null } | null;
    }>;
    canCardPay: boolean;
    /** A bill or recharge: the Bills page's connections, and the one the alert most likely paid. */
    bills: {
      providers: BillProvider[];
      suggested: { providerId: string; billId: string | null } | null;
      confident: boolean;
    } | null;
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
      holdings: HoldingRow[];
      suggestedHolding: string | null;
      reminderDue: string | null;
      /** A new holding's name unless renamed: AMFI's name for the scheme. */
      newName: string;
      newSchemeCode: string | null;
      bankPair: { id: string; amount: number; label: string; accountKey: string | null } | null;
    } | null;
    /** Any other debit: the holdings it can be recorded as buying into (null when investments are off-limits). */
    buy: { holdings: HoldingRow[] } | null;
  };
  prefill: { categoryId: string | null; description: string; note: string | null };
  funding: { accounts: FundingAccount[]; cards: FundingCard[]; order: FundingSourceKind[] };
  categories: CategoryRow[];
  contacts: Array<{ id: string; name: string; favorite: boolean; owesMe: number; iOwe: number }>;
  vehicles: Array<{
    id: string;
    name: string;
    kind: string;
    registrationNo: string | null;
    fuelType: string | null;
    active: boolean;
  }>;
  /** A medical expense: the hospitals and visits a bill can be filed under (null when Medical is off-limits). */
  medical: {
    hospitals: HospitalLite[];
    records: Array<{
      id: string;
      kind: MedicalRecordKind;
      purpose: string;
      hospitalId: string;
      patientContactId: string;
      occurredAt: string;
      dischargedAt: string | null;
    }>;
    /** Whether a new visit (and hospital) can be added from the form. */
    canAdd: boolean;
    /** The hospital the payee names, if one does. */
    suggestedHospitalId: string | null;
  } | null;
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

/** `days` after a YYYY-MM-DD day. */
function addDays(ymd: string, days: number) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The same day next month, held to the month's last day (31 Jan → 28 Feb). */
function monthOn(ymd: string) {
  const [y, m, d] = ymd.split("-").map(Number);
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, last))).toISOString().slice(0, 10);
}

/** What a vehicle is filled in, as the transaction dialog labels it. */
function fuelUnitOf(fuelType: string | null): { unit: string; label: string } | null {
  if (!fuelType) return null;
  if (fuelType === "ELECTRIC") return { unit: "kWh", label: "Units (kWh)" };
  if (fuelType === "CNG") return { unit: "kg", label: "Kg" };
  return { unit: "L", label: "Litres" };
}

/**
 * Where a new holding of this kind most likely goes: the wallet most such
 * holdings are kept in — for a stock, failing that, the only wallet there is.
 */
function defaultWallet(kind: HoldingKind, rows: HoldingRow[], wallets: Array<{ id: string }>): string {
  const same = rows.filter((r) => (kind === "STOCK") === (r.kind === "STOCK"));
  const stockFallback = kind === "STOCK" ? (usualWallet(rows) ?? (wallets.length === 1 ? wallets[0].id : null)) : null;
  return usualWallet(same) ?? stockFallback ?? "none";
}

/** The brokerage wallet most of these holdings are kept in — where a new one likely goes. */
function usualWallet(holdings: Array<{ wallet: { id: string } | null }>): string | null {
  const n = new Map<string, number>();
  for (const h of holdings) if (h.wallet) n.set(h.wallet.id, (n.get(h.wallet.id) ?? 0) + 1);
  let best: string | null = null;
  for (const [id, c] of n) if (best == null || c > n.get(best)!) best = id;
  return best;
}

function shortDay(ymd: string) {
  return new Date(`${ymd}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
}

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
  /** Calls the form's API; `query` reaches its fund and stock search ("?search=fund&q=…"). */
  request: (method: "GET" | "POST", body?: unknown, query?: string) => Promise<Response>;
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
  /**
   * Card payment: points / cashback that paid part of the bill on top of the
   * debit. null = the bill minus what the bank paid.
   */
  const [reward, setReward] = useState<string | null>(null);
  /** A bill or recharge: the connection; the bill picked (null = the likeliest); a new bill's date. */
  const [billProviderId, setBillProviderId] = useState("");
  const [billPick, setBillPick] = useState<string | null>(null);
  const [billDate, setBillDate] = useState("");
  /** An electricity bill's readings, typed with the payment (closed until asked for). */
  const [readingsOpen, setReadingsOpen] = useState(false);
  const [typedReadings, setTypedReadings] = useState<Partial<MeterReadingDraft>>({});
  const [useAdvance, setUseAdvance] = useState(true);
  /** A recharge: the plan's days (null = the connection's usual), and whether they add onto what's left. */
  const [validityDays, setValidityDays] = useState<string | null>(null);
  const [extendPlan, setExtendPlan] = useState(true);
  const [closePair, setClosePair] = useState(true);
  const [contactId, setContactId] = useState("");
  const [purpose, setPurpose] = useState<Purpose | "">("");
  const [leftoverKind, setLeftoverKind] = useState<LeftoverKind | "">("");
  const [holdingId, setHoldingId] = useState("");
  const [units, setUnits] = useState("");
  const [nav, setNav] = useState("");
  const [closeBank, setCloseBank] = useState(true);
  const [draft, setDraft] = useState<NewHoldingDraft>(emptyDraft("MUTUAL_FUND"));
  /** A debit bought from a wallet: what the buy cost; "" until typed — then quantity × price. */
  const [cost, setCost] = useState("");
  /** The vehicle picked, or "none"; null until changed — then the only vehicle, if there's one. */
  const [vehicleId, setVehicleId] = useState<string | null>(null);
  const [fuelQuantity, setFuelQuantity] = useState("");
  const [fuelOdometer, setFuelOdometer] = useState("");
  /** A medical expense: the patient, the hospital (null = the one the payee names), the visit ("new" = add one). */
  const [medPatient, setMedPatient] = useState("");
  const [medHospital, setMedHospital] = useState<string | null>(null);
  const [medHospitalDraft, setMedHospitalDraft] = useState<NewHospitalDraft>({ name: "", kind: null });
  const [medRecord, setMedRecord] = useState<string | null>(null);
  const [medKind, setMedKind] = useState<MedicalRecordKind>("CHECKUP");
  const [medPurpose, setMedPurpose] = useState<string | null>(null);
  const [medDate, setMedDate] = useState<string | null>(null);
  const [medStage, setMedStage] = useState<HospitalizationStage>("DURING");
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
      setReward(null);
      const util = v.record.bills;
      setBillProviderId(util?.suggested?.providerId ?? (util?.providers.length === 1 ? util.providers[0].id : ""));
      setBillPick(util?.suggested?.billId ?? null);
      setBillDate("");
      setUseAdvance(true);
      setValidityDays(null);
      setExtendPlan(true);
      setContactId(v.record.suggestedContact ?? "");
      setPurpose(v.record.suggestedContact ? purposeFor(v, v.record.suggestedContact) : "");
      setCategoryId(v.prefill.categoryId ?? "");
      setDescription(v.record.defaultKind === "expense" ? v.prefill.description : "");
      const inv = v.record.invest;
      // A debit recorded as an investment most often buys a stock.
      if (!inv) setDraft(emptyDraft("STOCK"));
      if (inv) {
        setHoldingId(inv.suggestedHolding ?? "new");
        setUnits(String(inv.units));
        setNav(String(inv.nav));
        setDraft({
          ...emptyDraft("MUTUAL_FUND"),
          name: inv.newName,
          scheme: inv.newSchemeCode ? { code: inv.newSchemeCode, name: inv.newName } : null,
        });
        // A fund held in a brokerage is bought from its wallet (fixed below);
        // otherwise the bank debit for the same money says which account paid.
        const wallets = new Set(v.funding.accounts.filter((x) => x.kind === "BROKERAGE").map((x) => `account:${x.id}`));
        setSource(v.alert.source && !wallets.has(v.alert.source) ? v.alert.source : (inv.bankPair?.accountKey ?? ""));
      }
    },
    [request, purposeFor],
  );

  // The new-holding pickers search through the form's API, which works in
  // Telegram too (the app's /api/market routes need an app session).
  const searchFund = useCallback(
    async (q: string): Promise<MfSearchResult[] | null> => {
      const res = await request("GET", undefined, `?search=fund&q=${encodeURIComponent(q)}`);
      const data: unknown = await res.json().catch(() => null);
      return res.ok && Array.isArray(data) ? (data as MfSearchResult[]) : null;
    },
    [request],
  );
  const searchStock = useCallback(
    async (q: string): Promise<SymbolSearchResult[]> => {
      const res = await request("GET", undefined, `?search=stock&q=${encodeURIComponent(q)}`);
      const data: unknown = await res.json().catch(() => null);
      return res.ok && Array.isArray(data) ? (data as SymbolSearchResult[]) : [];
    },
    [request],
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
            kinds:
              kind === "card"
                ? CARD_BILL_SOURCE_KINDS
                : kind === "invest" && view?.record.invest
                  ? INVEST_SOURCE_KINDS
                  : ALL_SOURCE_KINDS,
            amount: amtNum,
            direction: isIncome ? "in" : "out",
          })
        : [],
    [funding, kind, amtNum, isIncome, view],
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
        hint:
          c.bill && c.bill.due > 0.005
            ? `bill ${formatINR(c.bill.due)}${c.bill.dueDate ? ` · due ${shortDay(c.bill.dueDate)}` : ""}`
            : c.due > 0.005
              ? `no bill due · ${formatINR(c.due)} unbilled`
              : "nothing due",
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
  // A card bill payment: the bill it goes against, and what of it the bank
  // didn't pay — taken as points / cashback unless the user says otherwise.
  const payCard = kind === "card" ? (view.record.cards.find((c) => c.id === cardId) ?? null) : null;
  const bill = payCard?.bill && payCard.bill.due > 0.005 ? payCard.bill : null;
  const billGap = bill && amtNum > 0 ? round2(Math.max(0, bill.due - amtNum)) : 0;
  const rewardNum = reward === null ? billGap : round2(Math.max(0, Number(reward) || 0));
  const cleared = round2(amtNum + rewardNum);
  // A bill or recharge: the connection, the bill it pays (the one for this
  // amount, else the first due, else a new one) or the plan's new validity.
  const utility = view.record.bills;
  const conn = kind === "bill" ? (utility?.providers.find((p) => p.id === billProviderId) ?? null) : null;
  const unpaid = conn && !conn.prepaid ? conn.bills : [];
  const likelyBill = unpaid.find((b) => Math.abs(b.amount - amtNum) < 0.005) ?? unpaid[0] ?? null;
  const billKey =
    conn && !conn.prepaid
      ? billPick === "new" || unpaid.some((b) => b.id === billPick)
        ? billPick!
        : (likelyBill?.id ?? "new")
      : "";
  const paysBill = unpaid.find((b) => b.id === billKey) ?? null;
  // Short of the bill (> 0) or over it (< 0) — an estimate takes what was paid.
  const billDiff = paysBill && !paysBill.estimated && amtNum > 0 ? round2(paysBill.amount - amtNum) : 0;
  const advanceCover = conn && billDiff > 0.005 && conn.advance > 0.005 ? round2(Math.min(conn.advance, billDiff)) : 0;
  const newBillDate = billDate || date;
  // Readings go on a new bill, or one that doesn't have them yet; the last
  // bill's current readings are this one's previous.
  const meter = conn && !conn.prepaid ? conn.meter : null;
  const readingsFit = !!meter && (billKey === "new" || (!!paysBill && !paysBill.hasReadings));
  const readings: MeterReadingDraft = {
    importPrev: typedReadings.importPrev ?? (meter?.importFrom != null ? String(meter.importFrom) : ""),
    importCurr: typedReadings.importCurr ?? "",
    exportPrev: typedReadings.exportPrev ?? (meter?.exportFrom != null ? String(meter.exportFrom) : ""),
    exportCurr: typedReadings.exportCurr ?? "",
  };
  const sendReadings =
    readingsFit && readingsOpen && (readings.importCurr.trim() !== "" || readings.exportCurr.trim() !== "");
  const daysText = validityDays ?? (conn?.validityDays != null ? String(conn.validityDays) : "");
  const daysNum = Number(daysText);
  const planLive = !!conn?.prepaid && !!conn.validUntil && !!date && conn.validUntil > date;
  const newExpiry =
    conn?.prepaid && Number.isInteger(daysNum) && daysNum > 0 && date
      ? addDays(planLive && extendPlan ? conn.validUntil! : date, daysNum)
      : null;
  const providerOptions: NativeSelectOption[] = (utility?.providers ?? []).map((p) => ({
    value: p.id,
    label: `${p.name}${p.connection ? ` · ${p.connection}` : ""}`,
    hint: p.prepaid
      ? `${p.kindLabel} · ${p.validUntil ? `${date && p.validUntil < date ? "ran out" : "valid till"} ${shortDay(p.validUntil)}` : "prepaid"}`
      : `${p.kindLabel} · ${
          p.bills.length
            ? `${p.bills.length > 1 ? `${p.bills.length} bills · ` : ""}${money(p.bills[0].amount)} due ${shortDay(p.bills[0].dueDate)}`
            : "no bill due"
        }`,
  }));
  const billOptions: NativeSelectOption[] = [
    ...unpaid.map((b) => ({
      value: b.id,
      label: `${money(b.amount)}${b.estimated ? " (estimate)" : ""} · due ${shortDay(b.dueDate)}`,
      hint: `billed ${shortDay(b.billDate)}`,
    })),
    { value: "new", label: "＋ A new bill", hint: "not on the Bills page yet" },
  ];
  const inv = view.record.invest;
  const buy = view.record.buy;
  const holdingRows = inv ? inv.holdings : (buy?.holdings ?? []);
  const held = kind === "invest" ? (holdingRows.find((h) => h.id === holdingId) ?? null) : null;
  const wallets = funding.accounts.filter((x) => x.kind === "BROKERAGE");
  const newWalletId = draft.walletId ?? defaultWallet(draft.kind, holdingRows, wallets);
  // The brokerage wallet the holding is kept in — or a new one is put in.
  const holdingWallet =
    kind === "invest" ? (held?.wallet?.id ?? (holdingId === "new" && newWalletId !== "none" ? newWalletId : null)) : null;
  // A Coin allotment for a fund in a wallet is bought from that wallet and
  // nowhere else; a bank debit bought into one tops the wallet up first.
  const lockedWallet = inv ? holdingWallet : null;
  const buyWallet = inv ? null : holdingWallet;
  const holdingKind = (holdingId === "new" ? draft.kind : held?.kind) ?? null;
  const isStock = holdingKind === "STOCK";
  const payKey = lockedWallet ? `account:${lockedWallet}` : source;
  const own = fundsOf(payKey, funding);
  const pair = view.record.pair;
  const pairFits = !!pair && kind === "transfer" && !!pair.accountKey && pair.accountKey === other;
  const isTransfer = kind === "transfer" || kind === "contact";
  const contact = view.contacts.find((c) => c.id === contactId) ?? null;
  const owedThisWay = contact ? (isIncome ? contact.owesMe : contact.iOwe) : 0;
  const settleLeftover = kind === "contact" && purpose === "settle" ? round2(amtNum - owedThisWay) : 0;
  const needsLeftover = settleLeftover > 0.005 && owedThisWay > 0.005;
  const walletLocked = !!lockedWallet;
  // Bought from a wallet, the bank debit for the same money is the top-up
  // that put it there — recorded as that transfer when ticked.
  const bankPair = kind === "invest" ? (inv?.bankPair ?? null) : null;
  const topUpFrom = lockedWallet && bankPair?.accountKey?.startsWith("account:") ? bankPair.accountKey : null;
  const topUp = topUpFrom && closeBank ? { from: fundsOf(topUpFrom, funding), amount: bankPair!.amount } : null;
  const holdingOptions: NativeSelectOption[] = [
    ...holdingRows.map((h) => ({
      value: h.id,
      label: h.name,
      hint: `${inv ? "" : h.kind === "STOCK" ? "stock · " : h.kind === "SIP" ? "SIP · " : "fund · "}${h.units.toLocaleString("en-IN", {
        maximumFractionDigits: 3,
      })} ${h.kind === "STOCK" ? "shares" : "units"}${h.wallet ? ` · ${h.wallet.name}` : ""}`,
    })),
    { value: "new", label: "＋ New holding", hint: "added with this purchase" },
  ];
  // Bought from a wallet, the buy costs what it cost; the rest of the top-up stays there.
  const costDefault = Number(units) > 0 && Number(nav) > 0 ? round2(Number(units) * Number(nav)) : amtNum;
  const costNum = cost === "" ? costDefault : Number(cost) || 0;
  const buyWalletFunds = buyWallet ? fundsOf(`account:${buyWallet}`, funding) : null;
  const sipNote = `${money(inv || !buyWallet ? amtNum : costNum)} a month, next due ${
    date ? dayLabel(monthOn(date)) : "a month on"
  } — reminders on the Reminders page${inv ? ", cleared by the next allotments" : ""}.`;

  // The side money leaves from, and whether it holds enough (a wallet with
  // the top-up going in first).
  const payer =
    kind === "transfer" && isIncome ? fundsOf(other, funding) : !isIncome ? own : null;
  const extra = topUp?.amount ?? 0;
  const payShort =
    payer && payer.available != null && amtNum > payer.available + extra + 0.005
      ? payer.limit
        ? `${payer.label} has ${money(Math.max(0, payer.available))} of its limit left — ${money(round2(amtNum - payer.available))} short.`
        : `${payer.label} has ${money(payer.available)} — ${money(round2(amtNum - payer.available - extra))} short. ${
            walletLocked && !topUp ? "Record the top-up into the wallet first." : "Record the money that came into it first, or pick another account."
          }`
      : null;
  const topUpShort =
    topUp?.from && topUp.from.available != null && topUp.amount > topUp.from.available + 0.005
      ? `${topUp.from.label} has ${money(topUp.from.available)} — not enough for the ${money(topUp.amount)} top-up. Record the money that came into it first.`
      : null;
  const buyShort =
    buyWalletFunds && buyWalletFunds.available != null && costNum > buyWalletFunds.available + amtNum + 0.005
      ? `${buyWalletFunds.label} has ${money(buyWalletFunds.available)} — with this ${money(amtNum)} that's ${money(
          round2(buyWalletFunds.available + amtNum),
        )}, short of the ${money(costNum)} it cost.`
      : null;
  const short = payShort ?? topUpShort ?? buyShort;

  // A vehicle expense picks its vehicle, as the transaction dialog does.
  const selectedCategory = view.categories.find((c) => c.id === categoryId);
  const vehicleMode =
    kind === "expense" && !isIncome && inVehicleCategoryTree(selectedCategory, view.categories);
  const fuelMode = vehicleMode && selectedCategory?.name.toLowerCase() === "fuel";
  const activeVehicles = view.vehicles.filter((v) => v.active);
  const vehiclePick = vehicleId ?? (activeVehicles.length === 1 ? activeVehicles[0].id : "none");
  const vehicle = vehicleMode ? (view.vehicles.find((v) => v.id === vehiclePick) ?? null) : null;
  const fuelUnit = fuelUnitOf(vehicle?.fuelType ?? null);
  const vehicleOptions: NativeSelectOption[] = [
    { value: "none", label: "No vehicle" },
    ...view.vehicles.map((v) => ({
      value: v.id,
      label: `${v.name}${v.registrationNo ? ` · ${v.registrationNo}` : ""}`,
      hint: v.active ? v.kind.toLowerCase().replace(/_/g, " ") : "sold",
    })),
  ];

  // A medical expense files the bill under a patient's visit at a hospital,
  // as the transaction dialog does — picked here, or added on the spot.
  const med = view.medical;
  const medicalMode = kind === "expense" && !isIncome && !!med && inMedicalCategoryTree(selectedCategory, view.categories);
  const medHospitalPick = medHospital ?? med?.suggestedHospitalId ?? "";
  const medNewHospital = medHospitalPick === NEW_HOSPITAL;
  const medVisits =
    medicalMode && medPatient && medHospitalPick && !medNewHospital
      ? med!.records.filter((r) => r.patientContactId === medPatient && r.hospitalId === medHospitalPick)
      : [];
  // No visit on record at this hospital: the only choice is a new one.
  const medRecordPick = medNewHospital ? "new" : (medRecord ?? (medVisits.length ? "" : "new"));
  const medVisit = medVisits.find((r) => r.id === medRecordPick) ?? null;
  const medPurposeShown = medPurpose ?? purposeFromCategory(selectedCategory?.name) ?? "";
  const medDateShown = medDate ?? date;
  const medVisitOptions: NativeSelectOption[] = [
    ...medVisits.map((r) => ({
      value: r.id,
      label: recordLabel(r),
      hint: r.kind === "HOSPITALIZATION" && !r.dischargedAt ? "ongoing" : undefined,
    })),
    ...(med?.canAdd ? [{ value: "new", label: "＋ A new visit" }] : []),
  ];
  const medHospitalName = medNewHospital
    ? medHospitalDraft.name.trim()
    : (med?.hospitals.find((h) => h.id === medHospitalPick)?.name ?? "");
  /** Why the medical part can't be saved yet, when the patient is set. */
  const medProblem = !medicalMode || !medPatient
    ? null
    : !medHospitalPick
      ? "Pick the hospital"
      : medNewHospital && !medHospitalDraft.name.trim()
        ? "Name the hospital"
        : medRecordPick === ""
          ? "Pick the visit"
          : medRecordPick === "new" && !medPurposeShown.trim()
            ? "Say what the visit was for"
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
        ...(buy && !isIncome ? [{ key: "invest" as Kind, label: "Investment", hint: "Stocks or funds bought" }] : []),
        ...(utility?.providers.length && !isIncome
          ? [{ key: "bill" as Kind, label: "Bill or recharge", hint: "Pays a bill or recharges a plan" }]
          : []),
      ];

  async function submit(action: "record" | "skip") {
    if (!view) return;
    setError(null);
    if (action === "record") {
      if (!(amtNum > 0)) return setError("Enter an amount more than ₹0.");
      if (!date) return setError("Pick a date.");
      if (!payKey) return setError(isIncome ? "Pick where the money came in." : "Pick what it was paid from.");
      if (own && !own.accountId) return setError(a.sourceNote ?? "That card isn't linked to an account — pick another.");
      if (kind === "transfer" && !other) {
        return setError(isIncome ? "Pick the account the money came from." : "Pick the account the money went to.");
      }
      if (kind === "card" && !cardId) return setError("Pick the credit card you paid.");
      if (kind === "bill") {
        if (!conn) return setError("Pick the connection this paid.");
        if (conn.prepaid) {
          if (!conn.canRecharge) return setError("Only the connection's owner or an admin can recharge it.");
          if (!(Number.isInteger(daysNum) && daysNum > 0 && daysNum <= 3650)) {
            return setError("Enter how many days the plan is valid for.");
          }
        } else if (billKey === "new" && newBillDate > date) {
          return setError("The bill date can't be after the day it was paid.");
        } else if (sendReadings) {
          const problem = readingsProblem(readings, meter!.netMetered);
          if (problem) return setError(problem);
        }
      }
      if (kind === "contact") {
        if (!contactId) return setError(isIncome ? "Pick who sent it." : "Pick who you sent it to.");
        if (!purpose) return setError("Say what this money is.");
        if (needsLeftover && !leftoverKind) return setError(`Say what the extra ${money(settleLeftover)} is.`);
      }
      if (kind === "invest") {
        if (!holdingId) return setError(inv ? "Pick the fund this went into." : "Pick the holding, or add a new one.");
        if (holdingId === "new") {
          const problem = draftProblem(draft);
          if (problem) return setError(problem);
        }
        if (!(Number(units) > 0) || !(Number(nav) > 0)) {
          return setError(isStock ? "Enter the shares and the price." : "Enter the units and the NAV.");
        }
        if (buyWallet && !(costNum > 0)) return setError("Enter what the purchase cost.");
      }
      if (medProblem) return setError(`${medProblem}, or clear the patient.`);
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
              source: payKey,
              amount: amtNum,
              date,
              description,
              recordAnyway,
              ...(kind === "expense"
                ? {
                    categoryId: categoryId || null,
                    splits: ready.map((s) => ({ contactId: s.contactId, amount: s.amount, isRecoverable: s.isRecoverable })),
                    ...(vehicle
                      ? {
                          vehicleId: vehicle.id,
                          ...(fuelMode && Number(fuelQuantity) > 0 ? { fuelQuantity: Number(fuelQuantity) } : {}),
                          ...(fuelMode && fuelOdometer ? { fuelOdometer: Number(fuelOdometer) } : {}),
                        }
                      : {}),
                    ...(medicalMode && medPatient
                      ? {
                          medical:
                            medRecordPick === "new"
                              ? {
                                  stage: medKind === "HOSPITALIZATION" ? medStage : undefined,
                                  new: {
                                    patientContactId: medPatient,
                                    ...(medNewHospital
                                      ? { hospitalName: medHospitalDraft.name.trim(), hospitalKind: medHospitalDraft.kind ?? undefined }
                                      : { hospitalId: medHospitalPick }),
                                    kind: medKind,
                                    purpose: medPurposeShown.trim(),
                                    date: medDateShown,
                                  },
                                }
                              : { recordId: medRecordPick, stage: medVisit?.kind === "HOSPITALIZATION" ? medStage : undefined },
                        }
                      : {}),
                  }
                : { categoryId: null, splits: [] }),
              ...(kind === "transfer" ? { other, ...(pairFits && closePair ? { closePairId: pair!.id } : {}) } : {}),
              ...(kind === "card" ? { cardId, ...(rewardNum > 0 ? { reward: rewardNum } : {}) } : {}),
              ...(kind === "bill" && conn
                ? {
                    bill: conn.prepaid
                      ? { providerId: conn.id, validityDays: daysNum, extendFromCurrent: extendPlan }
                      : {
                          providerId: conn.id,
                          billId: billKey,
                          ...(billKey === "new" ? { billDate: newBillDate } : {}),
                          ...(advanceCover > 0 ? { useAdvance } : {}),
                          ...(sendReadings ? { readings: readingsPayload(readings, meter!.netMetered) } : {}),
                        },
                  }
                : {}),
              ...(kind === "contact"
                ? { contactId, purpose, ...(needsLeftover && leftoverKind ? { leftover: leftoverKind } : {}) }
                : {}),
              ...(kind === "invest"
                ? {
                    investmentId: holdingId,
                    ...(holdingId === "new"
                      ? {
                          newHolding: {
                            kind: draft.kind,
                            name: draft.name.trim(),
                            walletId: newWalletId === "none" ? null : newWalletId,
                            schemeCode: draftSchemeCode(draft),
                            symbol: draft.kind === "STOCK" ? draft.symbol : null,
                            exchange: draft.kind === "STOCK" ? draft.exchange : null,
                          },
                        }
                      : {}),
                    ...(buyWallet ? { cost: costNum } : {}),
                    units: Number(units),
                    price: Number(nav),
                    ...(bankPair && closeBank && (!lockedWallet || topUpFrom) ? { closePairId: bankPair.id } : {}),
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
        <h1 className="text-lg font-semibold">{inv || kind === "invest" ? "Record a purchase" : isIncome ? "Record income" : "Record expense"}</h1>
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

      {kind === "invest" && (inv || buy) && (
        <div className="space-y-3 rounded-xl border bg-muted/30 p-3">
          <div className="text-[11px] text-muted-foreground">
            {inv ? (
              <>
                Coin allotment{inv.folio ? ` · folio ${inv.folio}` : ""} · {money(inv.invested)} into units
                {inv.stampDuty ? ` + ${money(inv.stampDuty)} stamp duty` : ""}
              </>
            ) : (
              "A stock or fund bought with this money — as the Invest tab on the Transactions page records it."
            )}
          </div>
          <div className="block">
            <span className="text-xs font-medium">Holding</span>
            <div className="mt-1">
              <NativeSelect
                value={holdingId}
                onChange={setHoldingId}
                options={holdingOptions}
                placeholder={inv ? "Pick the fund" : "Pick the stock or fund"}
                searchable
                searchPlaceholder="Search holdings…"
              />
            </div>
            {holdingId === "new" ? (
              <NewHoldingPanel
                kinds={inv ? ["MUTUAL_FUND", "SIP"] : ["STOCK", "MUTUAL_FUND", "SIP"]}
                draft={draft}
                onChange={setDraft}
                wallets={wallets.map((w) => ({ id: w.id, name: w.name, balance: w.balance }))}
                walletId={newWalletId}
                sipNote={sipNote}
                searchFund={searchFund}
                searchStock={searchStock}
              />
            ) : (
              <>
                {inv && holdingId && holdingId === inv.suggestedHolding && inv.reminderDue && (
                  <span className="mt-1 block text-[11px] text-muted-foreground">
                    Clears the SIP instalment due {dayLabel(inv.reminderDue)}.
                  </span>
                )}
                <button type="button" className="mt-1 block text-[11px] font-medium text-primary underline" onClick={() => setHoldingId("new")}>
                  Not in the list? Add it as a new holding
                </button>
              </>
            )}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="text-xs font-medium">{isStock ? "Shares" : "Units"}</span>
              <Input inputMode="decimal" value={units} onChange={(e) => setUnits(e.target.value)} placeholder={isStock ? "e.g. 2" : "e.g. 48.477"} />
            </label>
            <label className="block">
              <span className="text-xs font-medium">{isStock ? "Price per share (₹)" : "NAV (₹)"}</span>
              <Input inputMode="decimal" value={nav} onChange={(e) => setNav(e.target.value)} placeholder={isStock ? "e.g. 1,402.50" : "e.g. 10.31"} />
            </label>
          </div>
          {buyWallet && (
            <div className="space-y-1">
              <label className="block">
                <span className="text-xs font-medium">Cost incl. charges (₹)</span>
                <AmountInput value={cost === "" ? (costDefault ? String(costDefault) : "") : cost} onChange={setCost} placeholder="0" />
              </label>
              <span className="block text-[11px] text-muted-foreground">
                Held in {buyWalletFunds?.label ?? "a brokerage wallet"}: this {money(amtNum)} is recorded as the top-up into it
                {own ? ` from ${own.label}` : ""}, and the buy comes out of the wallet
                {costNum > 0 && costNum + 0.005 < amtNum ? ` — ${money(round2(amtNum - costNum))} stays there` : ""}.
              </span>
              {buyShort && <span className="block text-[11px] text-destructive">{buyShort}</span>}
            </div>
          )}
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
              {own?.label ?? held?.wallet?.name ?? "Brokerage wallet"}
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
          <span className="mt-1 block text-[11px] text-muted-foreground">
            The fund is held there, so it&apos;s bought from that wallet.
            {holdingId === "new" ? " Change “Held in” above to pay from a bank account." : ""}
          </span>
        ) : a.sourceNote && !source ? (
          <span className="mt-1 block text-[11px] text-amber-600 dark:text-amber-400">{a.sourceNote}</span>
        ) : !a.source ? (
          <span className="mt-1 block text-[11px] text-muted-foreground">
            Remembered for {a.sourceLabel} — later alerts from it fill this in.
          </span>
        ) : null}
        {payShort && payer === own && <span className="mt-1 block text-[11px] text-destructive">{payShort}</span>}
      </label>

      {bankPair &&
        (lockedWallet && !topUpFrom ? (
          <p className="rounded-xl border border-sky-500/40 bg-sky-500/10 p-3 text-[11px]">
            The bank alert {bankPair.label} looks like the top-up into {own?.label ?? "the wallet"}. Pick its bank account on that
            alert and record it as a transfer to the wallet.
          </p>
        ) : (
          <label className="flex items-start gap-2 rounded-xl border border-sky-500/40 bg-sky-500/10 p-3 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-[var(--primary)]"
              checked={closeBank}
              onChange={(e) => setCloseBank(e.target.checked)}
            />
            {lockedWallet ? (
              <span>
                <b>The bank alert {bankPair.label} is the top-up into {own?.label ?? "the wallet"}</b> — record it as that transfer
                too, so the bank and the wallet both come out right.
              </span>
            ) : (
              <span>
                <b>It&apos;s the same money as the bank alert</b> {bankPair.label} — close that one too, so it isn&apos;t counted
                twice.
              </span>
            )}
          </label>
        ))}
      {topUpShort && <p className="text-[11px] text-destructive">{topUpShort}</p>}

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
            {payShort && payer !== own && <span className="mt-1 block text-[11px] text-destructive">{payShort}</span>}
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
        <>
          <label className="block">
            <span className="text-xs font-medium">Card paid</span>
            <div className="mt-1">
              <NativeSelect value={cardId} onChange={setCardId} options={cardOptions} placeholder="Pick the credit card" />
            </div>
            <span className="mt-1 block text-[11px] text-muted-foreground">
              {bill ? (
                <>
                  Pays the <span className="font-medium text-foreground">{money(bill.due)}</span> bill
                  {bill.dueDate ? ` due ${dayLabel(bill.dueDate)}` : ""}
                  {bill.total != null && bill.total - bill.due > 0.005 ? ` (${money(round2(bill.total - bill.due))} of ${money(bill.total)} already paid)` : ""} — the
                  card&apos;s oldest unpaid statement.
                </>
              ) : payCard ? (
                "No bill due on this card right now — the payment counts toward the next one."
              ) : (
                "Pays the card's oldest unpaid statement, as paying from the card's page does."
              )}
            </span>
          </label>
          <label className="block">
            <span className="text-xs font-medium">Points / cashback used (₹)</span>
            <AmountInput
              value={reward ?? (billGap > 0 ? String(billGap) : "")}
              onChange={(v) => setReward(v)}
              placeholder="0 — optional"
            />
            <span className="mt-1 block text-[11px] text-muted-foreground">
              {reward === null && billGap > 0 && bill ? (
                <>
                  The bill is {money(bill.due)} and the bank paid {money(amtNum)}, so the{" "}
                  <span className="font-medium text-foreground">{money(billGap)}</span> difference is taken as points /
                  cashback (Cashback / Rewards income on the card). Paid only part of the bill? Set this to 0 and{" "}
                  {money(billGap)} stays due.
                </>
              ) : rewardNum > 0 && amtNum > 0 ? (
                <>
                  Clears <span className="font-medium text-foreground">{money(cleared)}</span> on the card —{" "}
                  {money(amtNum)} from the bank + {money(rewardNum)} points / cashback, recorded as Cashback / Rewards
                  income on the card.
                  {bill && bill.due - cleared > 0.005 ? ` ${money(round2(bill.due - cleared))} of the bill stays due.` : ""}
                  {bill && cleared - bill.due > 0.005 ? ` That's ${money(round2(cleared - bill.due))} more than the bill.` : ""}
                </>
              ) : (
                "Reward points or app cashback that paid part of this bill, on top of what the bank debited."
              )}
            </span>
            {reward !== null && billGap > 0 && rewardNum !== billGap && (
              <button
                type="button"
                className="mt-1 text-[11px] font-medium text-primary underline-offset-2 hover:underline"
                onClick={() => setReward(null)}
              >
                Use the difference ({money(billGap)})
              </button>
            )}
          </label>
        </>
      )}

      {kind === "bill" && (
        <div className="space-y-3">
          <label className="block">
            <span className="text-xs font-medium">Connection</span>
            <div className="mt-1">
              <NativeSelect
                value={billProviderId}
                onChange={(v) => {
                  setBillProviderId(v);
                  setBillPick(null);
                  setValidityDays(null);
                  setTypedReadings({});
                }}
                options={providerOptions}
                placeholder="Pick the bill or plan this paid"
                searchable={providerOptions.length > 6}
                searchPlaceholder="Search connections…"
              />
            </div>
            {!conn && (
              <span className="mt-1 block text-[11px] text-muted-foreground">
                The connections on the Bills page. Not there? Add it on the Bills page, or record this as an expense.
              </span>
            )}
          </label>

          {conn && !conn.prepaid && (
            <div className="space-y-2 rounded-xl border bg-muted/30 p-3">
              <label className="block">
                <span className="text-xs font-medium">Bill paid</span>
                <div className="mt-1">
                  <NativeSelect value={billKey} onChange={setBillPick} options={billOptions} placeholder="Pick the bill" />
                </div>
              </label>
              {billKey === "new" ? (
                <>
                  <label className="block">
                    <span className="text-xs font-medium">Bill date</span>
                    <DateInput value={newBillDate} onChange={(e) => setBillDate(e.target.value)} />
                  </label>
                  <p className="text-[11px] text-muted-foreground">
                    {unpaid.length ? "" : `No unpaid bill on ${conn.name}. `}Adds a{" "}
                    <span className="font-medium text-foreground">{money(amtNum)}</span> bill and marks it paid — the bill
                    itself{meter ? ", and readings if not typed here," : ""} can go on it later from the Bills page.
                  </p>
                </>
              ) : paysBill?.estimated ? (
                <p className="text-[11px] text-muted-foreground">
                  This bill was an estimate of {money(paysBill.amount)} — it becomes{" "}
                  <span className="font-medium text-foreground">{money(amtNum)}</span>, what was paid, and is marked paid.
                </p>
              ) : paysBill && billDiff > 0.005 ? (
                <div className="space-y-1.5 text-[11px] text-muted-foreground">
                  {advanceCover > 0 && (
                    <label className="flex items-start gap-2 text-sm text-foreground">
                      <input
                        type="checkbox"
                        className="mt-0.5 h-4 w-4 accent-[var(--primary)]"
                        checked={useAdvance}
                        onChange={(e) => setUseAdvance(e.target.checked)}
                      />
                      <span>
                        The other {money(advanceCover)} came from the advance{" "}
                        <span className="text-muted-foreground">({money(conn.advance)} held with {conn.name})</span>
                      </span>
                    </label>
                  )}
                  <p>
                    {advanceCover > 0 && useAdvance
                      ? `Marks the ${money(paysBill.amount)} bill paid — ${money(amtNum)} from this account + ${money(advanceCover)} from the advance.`
                      : `${money(billDiff)} less than the ${money(paysBill.amount)} bill — an offer or cashback on the payment? The bill is marked paid all the same, for the ${money(amtNum)} that left the account.`}
                  </p>
                </div>
              ) : paysBill && billDiff < -0.005 ? (
                <p className="text-[11px] text-muted-foreground">
                  {money(-billDiff)} more than the {money(paysBill.amount)} bill — a late fee or charges, recorded with it. The bill is
                  marked paid.
                </p>
              ) : paysBill ? (
                <p className="text-[11px] text-muted-foreground">
                  Marks the {money(paysBill.amount)} bill due {dayLabel(paysBill.dueDate)} paid, as Pay on the Bills page does.
                </p>
              ) : null}
              {readingsFit && meter && (
                <div className="border-t pt-2">
                  {readingsOpen ? (
                    <div className="space-y-2">
                      <span className="text-xs font-medium">
                        Meter readings{" "}
                        <span className="font-normal text-muted-foreground">
                          (optional{meter.netMetered ? " · solar net meter" : ""})
                        </span>
                      </span>
                      <MeterReadingsFields
                        netMetered={meter.netMetered}
                        value={readings}
                        onChange={(next) =>
                          setTypedReadings((typed) => {
                            const out = { ...typed };
                            for (const k of Object.keys(next) as (keyof MeterReadingDraft)[]) {
                              if (next[k] !== readings[k]) out[k] = next[k];
                            }
                            return out;
                          })
                        }
                        prefilled={{
                          importPrev: typedReadings.importPrev == null && meter.importFrom != null,
                          exportPrev: typedReadings.exportPrev == null && meter.exportFrom != null,
                        }}
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="text-[11px] font-medium text-primary underline-offset-2 hover:underline"
                      onClick={() => setReadingsOpen(true)}
                    >
                      ＋ Add the meter readings{meter.netMetered ? " (import and export)" : ""}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {conn?.prepaid && (
            <div className="space-y-2 rounded-xl border bg-muted/30 p-3">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="text-xs font-medium">Valid for</span>
                <Input
                  inputMode="numeric"
                  value={daysText}
                  onChange={(e) => setValidityDays(e.target.value.replace(/\D/g, "").slice(0, 4))}
                  className="h-8 w-20 text-center"
                  placeholder="28"
                  aria-label="Plan validity in days"
                />
                <span className="text-xs text-muted-foreground">days</span>
              </div>
              {planLive && (
                <label className="flex items-start gap-2 text-xs">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-4 w-4 accent-[var(--primary)]"
                    checked={extendPlan}
                    onChange={(e) => setExtendPlan(e.target.checked)}
                  />
                  <span>Add onto the current plan — it&apos;s valid till {dayLabel(conn.validUntil!)}</span>
                </label>
              )}
              <p className="text-[11px] text-muted-foreground">
                {newExpiry ? (
                  <>
                    Valid till <span className="font-medium text-foreground">{dayLabel(newExpiry)}</span> — you&apos;re reminded
                    before it runs out.
                  </>
                ) : (
                  "Enter the plan's validity to move its expiry on."
                )}
                {conn.lastRecharge != null && Math.abs(conn.lastRecharge - amtNum) > 0.005
                  ? ` The last recharge was ${money(conn.lastRecharge)}.`
                  : ""}
              </p>
              {!conn.canRecharge && (
                <p className="text-[11px] text-destructive">Only the connection&apos;s owner or an admin can recharge it.</p>
              )}
            </div>
          )}
        </div>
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

      {vehicleMode && (
        <div className="space-y-3 rounded-xl border bg-muted/30 p-3">
          <div className="block">
            <span className="text-xs font-medium">Vehicle</span>
            <div className="mt-1">
              <NativeSelect value={vehiclePick} onChange={setVehicleId} options={vehicleOptions} placeholder="Pick a vehicle" />
            </div>
            <span className="mt-1 block text-[11px] text-muted-foreground">
              {view.vehicles.length === 0
                ? "No vehicles yet — add one on the Vehicles page, then come back."
                : `Tags this ${selectedCategory?.name.toLowerCase() ?? "expense"} to the vehicle, so its running costs add up on the Vehicles page.`}
            </span>
          </div>
          {fuelMode && vehicle && (
            fuelUnit ? (
              <div className="space-y-1">
                <div className="grid grid-cols-2 gap-3">
                  <label className="block">
                    <span className="text-xs font-medium">Quantity ({fuelUnit.label})</span>
                    <Input
                      inputMode="decimal"
                      value={fuelQuantity}
                      onChange={(e) => setFuelQuantity(e.target.value.replace(/[^\d.]/g, "").slice(0, 10))}
                      placeholder={fuelUnit.unit === "kWh" ? "12.5" : "8.45"}
                    />
                  </label>
                  <label className="block">
                    <span className="text-xs font-medium">Odometer (km)</span>
                    <Input
                      inputMode="numeric"
                      value={fuelOdometer}
                      onChange={(e) => setFuelOdometer(e.target.value.replace(/\D/g, "").slice(0, 8))}
                      placeholder="e.g. 42150"
                    />
                  </label>
                </div>
                <span className="block text-[11px] text-muted-foreground">
                  Both optional — with them on every fill, the vehicle&apos;s page works out the mileage.
                </span>
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                {vehicle.name} has no fuel type set — set it on the Vehicles page to record litres, kWh or kg.
              </p>
            )
          )}
        </div>
      )}

      {medicalMode && med && (
        <div className="space-y-3 rounded-xl border bg-muted/30 p-3">
          <div className="block">
            <span className="text-xs font-medium">Patient</span>
            <div className="mt-1">
              <NativeSelect
                value={medPatient}
                onChange={(id) => {
                  setMedPatient(id);
                  setMedRecord(null);
                }}
                options={[
                  { value: "", label: "Not a visit — just the expense" },
                  ...view.contacts.map((c) => ({ value: c.id, label: c.name, favorite: c.favorite })),
                ]}
                placeholder="Who was treated?"
                searchable={view.contacts.length > 6}
                searchPlaceholder="Search people…"
              />
            </div>
            <span className="mt-1 block text-[11px] text-muted-foreground">
              {view.contacts.length === 0
                ? "No contacts yet — add the patient on the Contacts page, then come back."
                : "Files this bill under the patient's visit, so it adds up on the Medical page."}
            </span>
          </div>
          {medPatient && (
            <div className="block">
              <span className="text-xs font-medium">Hospital</span>
              <div className="mt-1">
                <HospitalSelect
                  hospitals={med.hospitals}
                  value={medHospitalPick}
                  onChange={(id) => {
                    setMedHospital(id);
                    setMedRecord(null);
                  }}
                  draft={medHospitalDraft}
                  onDraftChange={setMedHospitalDraft}
                />
              </div>
              {med.suggestedHospitalId && medHospitalPick === med.suggestedHospitalId && medHospital === null && (
                <span className="mt-1 block text-[11px] text-muted-foreground">Picked from the payee&apos;s name.</span>
              )}
            </div>
          )}
          {medPatient && medHospitalPick && !medNewHospital && (
            <div className="block">
              <span className="text-xs font-medium">Visit</span>
              <div className="mt-1">
                <NativeSelect value={medRecordPick} onChange={setMedRecord} options={medVisitOptions} placeholder="Which visit?" />
              </div>
              {medVisits.length === 0 && (
                <span className="mt-1 block text-[11px] text-muted-foreground">
                  No visit at {medHospitalName || "this hospital"} on record yet{med.canAdd ? " — this adds one." : "."}
                </span>
              )}
            </div>
          )}
          {medPatient && medHospitalPick && medRecordPick === "new" && med.canAdd && (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                {(Object.keys(RECORD_KIND_LABEL) as MedicalRecordKind[]).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setMedKind(k)}
                    className={`rounded-md border px-2 py-1.5 text-xs ${
                      medKind === k ? "border-foreground/60 bg-muted/60 font-medium" : "text-muted-foreground hover:bg-muted/40"
                    }`}
                  >
                    {RECORD_KIND_LABEL[k]}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="text-xs font-medium">What for?</span>
                  <div className="mt-1">
                    <PurposeSelect value={medPurposeShown} onChange={setMedPurpose} />
                  </div>
                </label>
                <label className="block">
                  <span className="text-xs font-medium">{medKind === "HOSPITALIZATION" ? "Admitted on" : "Visit date"}</span>
                  <div className="mt-1">
                    <Input type="date" value={medDateShown} onChange={(e) => setMedDate(e.target.value)} />
                  </div>
                </label>
              </div>
            </div>
          )}
          {medPatient && medHospitalPick && (medVisit?.kind === "HOSPITALIZATION" || (medRecordPick === "new" && medKind === "HOSPITALIZATION")) && (
            <div className="block">
              <span className="text-xs font-medium">Stage</span>
              <div className="mt-1">
                <NativeSelect
                  value={medStage}
                  onChange={(v) => setMedStage(v as HospitalizationStage)}
                  options={(Object.keys(STAGE_LABEL) as HospitalizationStage[]).map((st) => ({ value: st, label: STAGE_LABEL[st] }))}
                />
              </div>
            </div>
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
              : kind === "bill"
                ? "Optional"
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
                : kind === "bill"
                  ? conn?.prepaid
                    ? "Save recharge"
                    : "Save bill payment"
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
