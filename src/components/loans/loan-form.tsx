"use client";

import { forwardRef, useEffect, useImperativeHandle, useMemo, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import useSWR, { mutate as globalMutate } from "swr";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DateInput } from "@/components/ui/date-input";
import { AmountInput } from "@/components/ui/amount-input";
import { BankPicker } from "@/components/ui/bank-picker";
import { NativeSelect } from "@/components/ui/native-select";
import { DescriptionField } from "@/components/ui/description-field";
import { FundingSourcePicker } from "@/components/shared/funding-source-picker";
import { fundingSourceIds, fundingSourceValue } from "@/lib/funding-sources";
import { mutateBalances } from "@/lib/mutate-balances";
import {
  advanceByCycle,
  amortizationScheduleFixedEmi,
  cyclesBetween,
  defaultPrincipalInstalment,
  equalPrincipalSchedule,
  loanTotals,
  preEmiInterestEstimate,
  monthsPerCycle,
  scheduleTotals,
  type LoanFrequency,
} from "@/lib/loan-math";
import {
  cadenceMonths,
  INTEREST_CADENCE_OPTIONS,
  type LoanInterestCadence,
} from "@/lib/hand-loan-interest";
import { formatINR, formatDate } from "@/lib/utils";
import { nextStatementDueDate } from "@/lib/statement-period";
import type { LoanKind } from "@/generated/prisma/client";
import { fetcher } from "@/lib/swr-fetcher";
import {
  requestWithLockOverride,
  useLockOverride,
} from "@/contexts/lock-override";

type ChargeRow = { label: string; amount: string };
const DEFAULT_CHARGE_ROWS: ChargeRow[] = [
  { label: "Processing fee", amount: "" },
  // { label: "GST on processing fee", amount: "" },
  { label: "Stamp duty", amount: "" },
];

type GoldItemRow = {
  name: string;
  quantity: string;
  weightGrams: string;
  purity: string;
  notes: string;
};
const NEW_GOLD_ROW = (): GoldItemRow => ({
  name: "",
  quantity: "1",
  weightGrams: "",
  purity: "22",
  notes: "",
});

const FREQUENCY_OPTIONS: { value: LoanFrequency; label: string; tenureUnit: string }[] = [
  { value: "MONTHLY", label: "Monthly", tenureUnit: "months" },
  { value: "QUARTERLY", label: "Quarterly", tenureUnit: "quarters" },
  { value: "HALF_YEARLY", label: "Half-yearly", tenureUnit: "half-years" },
  { value: "YEARLY", label: "Yearly", tenureUnit: "years" },
];

type Card = {
  id: string;
  name: string;
  kind: "CREDIT" | "DEBIT";
  statementDate?: number | null;
  gracePeriod?: number | null;
  currentBalance?: number | null;
};
type Contact = {
  id: string;
  name: string;
  relationship: string | null;
  active: boolean;
  favorite?: boolean;
};

const KIND_OPTIONS: LoanKind[] = [
  "PERSONAL",
  "HOME",
  "CAR",
  "GOLD",
  "BUSINESS",
  "EDUCATION",
  "CREDIT_CARD_LOAN",
  "OTHER",
];

const KIND_LABEL: Record<LoanKind, string> = {
  PERSONAL: "Personal",
  HOME: "Home",
  CAR: "Car",
  GOLD: "Gold",
  BUSINESS: "Business",
  EDUCATION: "Education",
  CREDIT_CARD_LOAN: "Credit card loan",
  OTHER: "Other",
};


export type LoanFormHandle = {
  /** Trigger a submit from outside the component (e.g. a sibling DialogFooter button). */
  submit: () => void;
};

export type EditingLoan = {
  id: string;
  kind: LoanKind;
  source: "BANK" | "HAND_FORMAL" | "CARD_EMI";
  direction: "BORROWED" | "LENT";
  repaymentMode: "EMI" | "AD_HOC" | "EQUAL_PRINCIPAL";
  /** Equal-principal loans: the principal every instalment repays. */
  principalInstalment: number | null;
  lender: string;
  lenderContact: { id: string; name: string } | null;
  borrowerContact: { id: string; name: string } | null;
  interestCadence: LoanInterestCadence | null;
  memberContactId: string | null;
  memberContact: { id: string; name: string; relationship: string | null } | null;
  principal: number;
  outstanding: number;
  interestRate: number | null;
  gstOnInterest: number | null;
  emiAmount: number | null;
  tenure: number | null;
  frequency: LoanFrequency | null;
  charges: number | null;
  chargeBreakdown: { label: string; amount: number }[] | null;
  accountId: string | null;
  cardId: string | null;
  loanAccountNumber: string | null;
  loanStatementDate: number | null;
  loanGracePeriod: number | null;
  isExisting: boolean;
  startedAt: string;
  /** First instalment date, when the EMIs begin later than one cycle after the start. */
  firstDueDate: string | null;
  notes: string | null;
  goldItems: {
    name: string;
    quantity: number;
    weightGrams: number;
    purity: number | null;
    notes: string | null;
  }[];
};

type LoanFormProps = {
  source: "BANK" | "HAND_FORMAL" | "CARD_EMI";
  /** Which way the money went. Locked in edit mode — the API rejects changes. */
  direction?: "BORROWED" | "LENT";
  onSaved: () => void;
  /** Mirrors internal `submitting` state up so a parent button can disable. */
  onSubmittingChange?: (submitting: boolean) => void;
  lockedCardId?: string;
  /** When provided, the form prefills from this loan and submits via PATCH. */
  editingLoan?: EditingLoan;
};

export const LoanForm = forwardRef<LoanFormHandle, LoanFormProps>(function LoanForm(
  { source, direction: directionProp, onSaved, onSubmittingChange, lockedCardId, editingLoan },
  ref
) {
  const editing = !!editingLoan;
  // Direction is fixed by the route on create and by the record on edit.
  const direction = editingLoan?.direction ?? directionProp ?? "BORROWED";
  const isLent = direction === "LENT";
  const confirmOverride = useLockOverride();
  const { data: cardsData } = useSWR<{ cards: Card[] }>("/api/cards", fetcher);
  // Contacts back the HAND_FORMAL lender picker AND the "Member" picker
  // (the family member whose name/account the loan is under), so fetch them
  // for every source.
  const { data: contactsData, isLoading: contactsLoading } = useSWR<{
    members: Contact[];
  }>("/api/contacts", fetcher);
  const creditCards = (cardsData?.cards ?? []).filter((c) => c.kind === "CREDIT");
  // Show all active contacts, plus the currently-linked lender/member even if
  // archived so the edit form doesn't drop the selection silently.
  const linkedContactId =
    editingLoan?.borrowerContact?.id ?? editingLoan?.lenderContact?.id;
  const contacts = (contactsData?.members ?? []).filter(
    (m) =>
      m.active ||
      m.id === linkedContactId ||
      m.id === editingLoan?.memberContactId,
  );

  const today = useMemo(() => new Date().toISOString().slice(0, 10), []);
  const numStr = (n: number | null | undefined) =>
    n == null || !Number.isFinite(n) ? "" : String(n);
  const [kind, setKind] = useState<LoanKind>(
    (editingLoan?.kind as LoanKind) ?? "PERSONAL"
  );
  const [memberContactId, setMemberContactId] = useState(
    editingLoan?.memberContactId ?? ""
  );
  const [lender, setLender] = useState(editingLoan?.lender ?? "");
  // One state for whichever side of the loan the contact sits on. Which field
  // it maps to on submit depends on `direction`.
  const [counterpartyContactId, setCounterpartyContactId] = useState(
    (isLent ? editingLoan?.borrowerContact?.id : editingLoan?.lenderContact?.id) ??
      "",
  );
  // Money you lend is always settled ad-hoc. A borrowed hand loan can go either
  // way, so the user picks — informal borrowing is often interest-only for
  // months with the principal repaid whenever it's possible.
  const [repaymentMode, setRepaymentMode] = useState<
    "EMI" | "AD_HOC" | "EQUAL_PRINCIPAL"
  >(editingLoan?.repaymentMode ?? (isLent ? "AD_HOC" : "EMI"));
  const adHoc = isLent || repaymentMode === "AD_HOC";
  // Equal principal: the loan repays this much principal every instalment and
  // the interest on top, so the slice — not an EMI — is what gets entered.
  const [principalInstalment, setPrincipalInstalment] = useState(
    numStr(editingLoan?.principalInstalment),
  );
  // A new equal-principal loan whose EMIs begin later: the lender adds the
  // interest of the time before them to the loan, so its schedule opens on
  // more than the principal. Ticked, that interest — as typed, else estimated
  // — is added to the balance the loan starts with.
  const [addPreEmiInterest, setAddPreEmiInterest] = useState(false);
  const [preEmiInterest, setPreEmiInterest] = useState("");
  const [interestCadence, setInterestCadence] = useState<LoanInterestCadence | "">(
    editingLoan?.interestCadence ?? (isLent ? "MONTHLY" : ""),
  );
  const [principal, setPrincipal] = useState(numStr(editingLoan?.principal));
  const [outstanding, setOutstanding] = useState(
    editingLoan ? numStr(editingLoan.outstanding) : ""
  );
  const [interestRate, setInterestRate] = useState(
    numStr(editingLoan?.interestRate)
  );
  const [gstOnInterest, setGstOnInterest] = useState(
    editingLoan
      ? numStr(editingLoan.gstOnInterest)
      : source === "CARD_EMI"
        ? "18"
        : ""
  );
  const [emiAmount, setEmiAmount] = useState(numStr(editingLoan?.emiAmount));
  const [tenure, setTenure] = useState(numStr(editingLoan?.tenure));
  const [frequency, setFrequency] = useState<LoanFrequency>(
    (editingLoan?.frequency as LoanFrequency | null) ?? "MONTHLY"
  );
  const [goldItems, setGoldItems] = useState<GoldItemRow[]>(
    editingLoan && editingLoan.goldItems.length > 0
      ? editingLoan.goldItems.map((g) => ({
          name: g.name,
          quantity: String(g.quantity ?? 1),
          weightGrams: String(g.weightGrams),
          purity: g.purity != null ? String(g.purity) : "",
          notes: g.notes ?? "",
        }))
      : [NEW_GOLD_ROW()]
  );
  // Linked bank account as a picker value ("account:<id>" | "") — the
  // state is named apart from the `source` prop (BANK / HAND_FORMAL / …).
  const [accountSource, setAccountSource] = useState(
    fundingSourceValue("account", editingLoan?.accountId),
  );
  const [cardId, setCardId] = useState(
    editingLoan?.cardId ?? lockedCardId ?? ""
  );
  const [loanAccountNumber, setLoanAccountNumber] = useState(
    editingLoan?.loanAccountNumber ?? ""
  );
  const [loanStatementDate, setLoanStatementDate] = useState(
    editingLoan?.loanStatementDate != null ? String(editingLoan.loanStatementDate) : ""
  );
  const [loanGracePeriod, setLoanGracePeriod] = useState(
    editingLoan?.loanGracePeriod != null ? String(editingLoan.loanGracePeriod) : ""
  );
  const [hasSeparateLoanCard, setHasSeparateLoanCard] = useState(
    editingLoan?.loanStatementDate != null ||
      editingLoan?.loanGracePeriod != null
  );
  const [isExisting, setIsExisting] = useState(
    editingLoan
      ? editingLoan.isExisting
      : source === "CARD_EMI"
        ? true
        : false
  );
  const [startedAt, setStartedAt] = useState(
    editingLoan ? editingLoan.startedAt.slice(0, 10) : today
  );
  // "" = the first EMI falls one cycle after the start, as on most loans.
  const [firstDueDate, setFirstDueDate] = useState(
    editingLoan?.firstDueDate ? editingLoan.firstDueDate.slice(0, 10) : ""
  );
  // Bumped after every entry in the "Last EMI on" field so it re-reads the
  // date the tenure gives: an entry off the EMI grid snaps onto it, and one
  // the tenure can't follow (before the first EMI) is put back.
  const [maturityNonce, setMaturityNonce] = useState(0);
  const [notes, setNotes] = useState(editingLoan?.notes ?? "");
  const [chargeRows, setChargeRows] = useState<ChargeRow[]>(
    editingLoan
      ? editingLoan.chargeBreakdown && editingLoan.chargeBreakdown.length > 0
        ? editingLoan.chargeBreakdown.map((c) => ({
            label: c.label,
            amount: String(c.amount),
          }))
        : [{ label: "", amount: "" }]
      : DEFAULT_CHARGE_ROWS
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Mirror the busy flag up so a sibling DialogFooter button can disable
  // itself while the form is in flight.
  useEffect(() => {
    onSubmittingChange?.(submitting);
  }, [submitting, onSubmittingChange]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mirror prop into local state
    if (lockedCardId) setCardId(lockedCardId);
  }, [lockedCardId]);

  // Live EMI preview based on principal + rate + tenure, using the standard
  // reducing-balance formula. The user can still override emiAmount
  // explicitly: a bank's EMI is the one that gets charged, and it need not be
  // the formula's (rounding, or an EMI set to clear the loan before its
  // maturity). The preview then describes the loan at the EMI typed — what it
  // costs and how many instalments it takes — with the formula's EMI
  // alongside. `cycles` is 0 when the typed EMI cannot cover the interest.
  //
  // Never shown for an ad-hoc loan: an amortization table is a fiction when the
  // two parties agreed only a rate and a cadence. Nor for an equal-principal
  // loan, which has no EMI — it gets its own preview below.
  const equalPrincipal =
    !adHoc &&
    repaymentMode === "EQUAL_PRINCIPAL" &&
    source !== "CARD_EMI" &&
    kind !== "CREDIT_CARD_LOAN";
  const preview = useMemo(() => {
    if (adHoc || equalPrincipal) return null;
    const p = Number(principal);
    const r = Number(interestRate);
    const t = Number(tenure);
    const gst =
      (source === "CARD_EMI" || kind === "CREDIT_CARD_LOAN") && gstOnInterest
        ? Number(gstOnInterest)
        : null;
    if (!p || !t || !Number.isFinite(r) || r < 0) return null;
    const totals = loanTotals(p, r, t, frequency, gst);
    if (!totals.emi) return null;
    const standard = { ...totals, standardEmi: totals.emi, typed: false, cycles: t };
    const own = Number(emiAmount);
    if (!emiAmount || !Number.isFinite(own) || own <= 0 || own === totals.emi) {
      return standard;
    }
    const rows = amortizationScheduleFixedEmi(p, r, own, frequency, gst);
    return {
      ...scheduleTotals(p, rows),
      emi: own,
      standardEmi: totals.emi,
      typed: true,
      cycles: rows.length,
    };
  }, [adHoc, equalPrincipal, principal, interestRate, tenure, gstOnInterest, frequency, source, kind, emiAmount]);

  // Simple interest for one cadence period on the entered principal — a
  // ballpark so the user can sanity-check the rate, explicitly not a schedule.
  const adHocInterestHint = useMemo(() => {
    if (!adHoc) return null;
    const p = Number(principal);
    const r = Number(interestRate);
    const months = cadenceMonths(interestCadence || null);
    if (!p || !r || !months) return null;
    return Math.round(p * (r / 100) * (months / 12));
  }, [adHoc, principal, interestRate, interestCadence]);

  const tenureUnit =
    FREQUENCY_OPTIONS.find((f) => f.value === frequency)?.tenureUnit ?? "months";
  const totalLoanMonths = tenure ? Number(tenure) * monthsPerCycle(frequency) : 0;

  // A loan repaid in instalments on its own calendar can name its first EMI
  // date (a moratorium: disbursed now, EMIs begin months later). A
  // card-statement loan takes its dates from the statement cycle, and an
  // ad-hoc loan has no instalments. The server applies the same rule.
  const takesFirstDue =
    !adHoc && source !== "CARD_EMI" && kind !== "CREDIT_CARD_LOAN";
  const firstDue = takesFirstDue ? firstDueDate : "";
  // The last instalment, as the server will derive it: the tenure counts
  // instalments, from the first EMI date when there is one.
  const lastEmiOn = useMemo(() => {
    const t = Number(tenure);
    if (!takesFirstDue || !Number.isInteger(t) || t < 1 || !startedAt) return "";
    const d = firstDue
      ? advanceByCycle(new Date(firstDue), frequency, t - 1)
      : advanceByCycle(new Date(startedAt), frequency, t);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
  }, [takesFirstDue, tenure, startedAt, firstDue, frequency]);

  // When the EMI typed in clears the loan, where its instalments are dated on
  // the loan's own calendar.
  const payoffOn = useMemo(() => {
    if (!preview?.typed || preview.cycles < 1 || !takesFirstDue || !startedAt) return null;
    const d = firstDue
      ? advanceByCycle(new Date(firstDue), frequency, preview.cycles - 1)
      : advanceByCycle(new Date(startedAt), frequency, preview.cycles);
    return Number.isNaN(d.getTime()) ? null : d;
  }, [preview, takesFirstDue, startedAt, firstDue, frequency]);

  // Equal principal: what is being repaid (the balance when the loan is
  // already running, else the principal), the slice per instalment — as typed,
  // or the balance spread over the tenure — and the dated schedule that makes.
  //
  // Interest added before the first EMI is offered only on a new loan entered
  // from its start: a running loan states its balance outright ("Current
  // outstanding"), and so does an edit.
  const offersPreEmiInterest = equalPrincipal && !editing && !isExisting;
  const preEmiEstimate =
    offersPreEmiInterest && startedAt
      ? preEmiInterestEstimate(
          Number(principal) || 0,
          Number(interestRate) || 0,
          new Date(startedAt),
          firstDue ? new Date(firstDue) : null,
          frequency,
        )
      : 0;
  const preEmiAdded =
    offersPreEmiInterest && addPreEmiInterest
      ? preEmiInterest !== ""
        ? Math.max(0, Number(preEmiInterest) || 0)
        : preEmiEstimate
      : 0;
  const epBalance =
    (editing || isExisting) && outstanding !== ""
      ? Number(outstanding)
      : Number(principal) + preEmiAdded;
  const epDefaultSlice = equalPrincipal
    ? defaultPrincipalInstalment(epBalance, tenure ? Number(tenure) : null)
    : null;
  const epPreview = useMemo(() => {
    if (!equalPrincipal) return null;
    const slice = principalInstalment ? Number(principalInstalment) : epDefaultSlice;
    const r = Number(interestRate) || 0;
    if (!(epBalance > 0) || !slice || !(slice > 0) || !startedAt) return null;
    const first = firstDue
      ? new Date(firstDue)
      : advanceByCycle(new Date(startedAt), frequency, 1);
    const rows = equalPrincipalSchedule({
      outstanding: epBalance,
      annualRate: r,
      principalInstalment: slice,
      frequency,
      firstDue: first,
    });
    if (rows.length === 0) return null;
    return {
      slice,
      cycles: rows.length,
      first: rows[0].totalPaid,
      last: rows[rows.length - 1].totalPaid,
      lastOn: rows[rows.length - 1].dueDate,
      ...scheduleTotals(epBalance, rows),
    };
  }, [equalPrincipal, principalInstalment, epDefaultSlice, interestRate, epBalance, startedAt, firstDue, frequency]);

  // Only the tenure is stored, so a maturity date typed here is read back
  // into it — a sanction letter usually gives the date, not the count.
  function onLastEmiChange(iso: string) {
    const to = new Date(iso);
    const cycles = firstDue
      ? cyclesBetween(new Date(firstDue), to, frequency) + 1
      : cyclesBetween(new Date(startedAt), to, frequency);
    if (Number.isFinite(cycles) && cycles >= 1) setTenure(String(cycles));
    setMaturityNonce((n) => n + 1);
  }

  const goldItemsPayload = useMemo(
    () =>
      goldItems
        .map((g) => ({
          name: g.name.trim(),
          quantity: Number(g.quantity) || 1,
          weightGrams: Number(g.weightGrams) || 0,
          purity: g.purity ? Number(g.purity) : null,
          notes: g.notes.trim() || null,
        }))
        .filter((g) => g.name && g.weightGrams > 0),
    [goldItems]
  );
  const totalGoldGrams = goldItemsPayload.reduce(
    (s, g) => s + g.weightGrams * g.quantity,
    0
  );

  const effectiveEmi = emiAmount ? Number(emiAmount) : preview?.standardEmi ?? null;

  // Charges total + disbursed amount preview. Filtered breakdown drops
  // empty/zero rows so the API only sees real entries.
  const breakdown = useMemo(
    () =>
      chargeRows
        .map((c) => ({
          label: c.label.trim(),
          amount: Number(c.amount) || 0,
        }))
        .filter((c) => c.label && c.amount > 0),
    [chargeRows]
  );
  const chargesTotal = useMemo(
    () => breakdown.reduce((s, c) => s + c.amount, 0),
    [breakdown]
  );
  const principalNum = Number(principal) || 0;
  const disbursedAmount = Math.max(0, principalNum - chargesTotal);

  async function submit() {
    setError(null);
    const principalNum = Number(principal);
    if (!principalNum || principalNum <= 0) {
      setError("Enter principal");
      return;
    }
    if (source === "HAND_FORMAL") {
      // Only enforce on create. Editing legacy hand loans (created before
      // contacts existed) must still be saveable even when no contact is
      // linked — the user can pick one later.
      if (!editing && !counterpartyContactId) {
        setError(
          isLent ? "Pick the contact you lent to" : "Pick the contact you borrowed from",
        );
        return;
      }
    } else if (!lender.trim()) {
      setError("Enter lender");
      return;
    }
    if (adHoc && interestRate && !interestCadence) {
      setError("Pick how often interest is settled");
      return;
    }
    if (adHoc && interestCadence === "AT_MATURITY" && !tenure) {
      setError("End-of-tenure interest needs a term");
      return;
    }
    if (source === "CARD_EMI" && !cardId) {
      setError("Pick a credit card");
      return;
    }
    if (kind === "CREDIT_CARD_LOAN" && !cardId && !loanStatementDate) {
      setError("Pick a credit card or enter a statement day for the loan");
      return;
    }
    if (firstDue && firstDue <= startedAt) {
      setError("The first EMI date has to be after the start date");
      return;
    }
    setSubmitting(true);
    try {
      // Edit mode always sends outstanding (so the user can correct it
      // independently of principal). Create mode only sends it when the
      // user ticked "isExisting" and typed a value — or when interest is
      // added before the first EMI, where the loan starts above its principal
      // while the disbursement stays the principal.
      const outstandingPayload = editing
        ? outstanding !== ""
          ? Number(outstanding)
          : principalNum
        : isExisting && outstanding !== ""
          ? Number(outstanding)
          : preEmiAdded > 0
            ? Math.round((principalNum + preEmiAdded) * 100) / 100
            : undefined;

      // For HAND_FORMAL the server resolves the canonical name from the picked
      // contact, but the validator still requires a non-empty string — fall
      // back to the contact's name we have on hand.
      const submittedLender =
        source === "HAND_FORMAL"
          ? (contacts.find((c) => c.id === counterpartyContactId)?.name ??
              lender.trim() ??
              "")
          : lender.trim();
      const payload = {
        kind,
        // A loan can be switched between the two instalment schedules after
        // it exists, so those two always say which they are; a bullet loan
        // stays what it is and an edit leaves the mode out.
        ...(editing
          ? adHoc
            ? {}
            : { repaymentMode: equalPrincipal ? "EQUAL_PRINCIPAL" : "EMI" }
          : {
              source,
              direction,
              repaymentMode: adHoc ? "AD_HOC" : equalPrincipal ? "EQUAL_PRINCIPAL" : "EMI",
            }),
        lender: submittedLender,
        // The contact goes on whichever side of the loan it belongs to. Sending
        // the wrong one is a 400 — the API refuses to put a lent loan on the
        // lender side of a contact's ledger.
        lenderContactId:
          source === "HAND_FORMAL" && !isLent ? counterpartyContactId || null : undefined,
        borrowerContactId: isLent ? counterpartyContactId || null : undefined,
        memberContactId: memberContactId || null,
        principal: principalNum,
        outstanding: outstandingPayload,
        interestRate: interestRate ? Number(interestRate) : null,
        // GST, a fixed EMI, and upfront charges are all bank constructs. The
        // server clamps these too; sending null keeps the two in agreement.
        gstOnInterest: adHoc ? null : gstOnInterest ? Number(gstOnInterest) : null,
        emiAmount: adHoc || equalPrincipal ? null : effectiveEmi ?? null,
        principalInstalment: equalPrincipal
          ? principalInstalment
            ? Number(principalInstalment)
            : null
          : null,
        tenure: tenure ? Number(tenure) : null,
        frequency: adHoc ? "MONTHLY" : frequency,
        interestCadence: adHoc ? interestCadence || null : undefined,
        accountId:
          source === "BANK" || source === "HAND_FORMAL"
            ? fundingSourceIds(accountSource).accountId
            : null,
        cardId:
          source === "CARD_EMI" || kind === "CREDIT_CARD_LOAN"
            ? cardId || null
            : null,
        loanAccountNumber: loanAccountNumber.trim() || null,
        loanStatementDate:
          kind === "CREDIT_CARD_LOAN" &&
          (hasSeparateLoanCard || !cardId) &&
          loanStatementDate
            ? Number(loanStatementDate)
            : null,
        loanGracePeriod:
          kind === "CREDIT_CARD_LOAN" &&
          (hasSeparateLoanCard || !cardId) &&
          loanGracePeriod
            ? Number(loanGracePeriod)
            : null,
        isExisting,
        startedAt,
        firstDueDate: firstDue || null,
        // Upfront charges are a bank construct — but a bank bullet loan is
        // still a bank loan, and gold loans do carry processing and valuation
        // fees. Only private lending gets them stripped.
        chargeBreakdown:
          adHoc && source !== "BANK" ? null : breakdown.length ? breakdown : null,
        charges:
          adHoc && source !== "BANK" ? null : breakdown.length ? chargesTotal : null,
        notes: notes.trim() || undefined,
        goldItems:
          kind === "GOLD"
            ? goldItemsPayload
            : editing
              ? []
              : undefined,
      };

      // A closed loan answers 423 on PATCH. Owners and Admins confirm in
      // a dialog and the request is re-sent with `force: true`.
      const { res, body, cancelled } = await requestWithLockOverride(
        (force) =>
          fetch(editing ? `/api/loans/${editingLoan!.id}` : "/api/loans", {
            method: editing ? "PATCH" : "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(force ? { ...payload, force: true } : payload),
          }),
        confirmOverride,
        { title: "Edit a closed loan?", confirmLabel: "Save anyway" },
      );
      if (cancelled) return;
      if (!res.ok) {
        setError(body.error ?? "Failed");
        return;
      }
      toast.success(
        editing
          ? "Loan updated"
          : source === "CARD_EMI"
            ? "EMI plan created — card limit updated"
            : "Loan created"
      );
      globalMutate((k) => typeof k === "string" && k.startsWith("/api/loans"));
      await mutateBalances();
      onSaved();
    } finally {
      setSubmitting(false);
    }
  }

  // Expose submit() so the parent dialog's footer can trigger it.
  useImperativeHandle(ref, () => ({ submit }));

  return (
    <div className="space-y-3">
      {source === "CARD_EMI" ? (
        <label className="block">
          <span className="text-xs font-medium">Merchant / description</span>
          <Input
            value={lender}
            onChange={(e) => setLender(e.target.value)}
            placeholder="What was purchased"
            autoFocus
            maxLength={120}
          />
        </label>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block">
            <span className="text-xs font-medium">{isLent ? "Lent to" : "Lender"}</span>
            {source === "HAND_FORMAL" ? (
              <div className="space-y-1">
                <div className="mt-1">
                  <NativeSelect
                    value={counterpartyContactId}
                    onChange={setCounterpartyContactId}
                    placeholder={
                      contactsLoading
                        ? "Loading contacts…"
                        : contacts.length > 0
                          ? "— pick a contact —"
                          : "No contacts yet"
                    }
                    options={contacts.map((c) => ({
                      value: c.id,
                      label: c.active ? c.name : `${c.name} (archived)`,
                      hint: c.relationship ?? undefined,
                      favorite: c.favorite,
                    }))}
                    disabled={contactsLoading || contacts.length === 0}
                    autoFocus
                  />
                </div>
                {!contactsLoading && contacts.length === 0 && (
                  <p className="text-[11px] text-muted-foreground">
                    Add the person under{" "}
                    <Link href="/contacts" className="underline">
                      Contacts
                    </Link>{" "}
                    first, then come back here.
                  </p>
                )}
                {isLent && (
                  // MemberCharge with OWED_TO_USER models the same obligation
                  // and also feeds net worth, so recording both double-counts.
                  <p className="text-[11px] text-muted-foreground">
                    Don&apos;t also record this as a &ldquo;they owe me&rdquo; charge
                    under Contacts — it would be counted twice.
                  </p>
                )}
                {editing &&
                  !counterpartyContactId &&
                  editingLoan?.lender && (
                    <p className="text-[11px] text-muted-foreground">
                      Currently:{" "}
                      <span className="font-medium text-foreground">
                        {editingLoan.lender}
                      </span>{" "}
                      — pick a contact to link this loan to your contacts ledger.
                    </p>
                  )}
              </div>
            ) : (
              <BankPicker value={lender} onChange={setLender} autoFocus />
            )}
          </label>
          <label className="block">
            <span className="text-xs font-medium">Kind</span>
            <div className="">
              <NativeSelect
                value={kind}
                onChange={(next) => setKind(next as LoanKind)}
                options={KIND_OPTIONS.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
              />
            </div>
          </label>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="block">
          <span className="text-xs font-medium">
            Loan account number{" "}
            <span className="font-normal text-muted-foreground">(optional)</span>
          </span>
          <Input
            value={loanAccountNumber}
            onChange={(e) => setLoanAccountNumber(e.target.value)}
            placeholder={
              kind === "CREDIT_CARD_LOAN"
                ? "AAN / loan a/c number"
                : "e.g. 3012 5XXXX 7890"
            }
            maxLength={40}
          />
        </label>
        <label className="block">
          <span className="text-xs font-medium">
            Member{" "}
            <span className="font-normal text-muted-foreground">(optional)</span>
          </span>
          <div className="mt-1">
            <NativeSelect
              value={memberContactId}
              onChange={setMemberContactId}
              searchable
              placeholder={
                contactsLoading
                  ? "Loading…"
                  : contacts.length > 0
                    ? "— Not linked —"
                    : "No contacts yet"
              }
              disabled={contactsLoading || contacts.length === 0}
              options={[
                { value: "", label: "— Not linked —" },
                ...contacts.map((c) => ({
                  value: c.id,
                  label: c.active ? c.name : `${c.name} (archived)`,
                  hint: c.relationship ?? undefined,
                  favorite: c.favorite,
                })),
              ]}
            />
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Whose name / account this loan is under (e.g. wife, father).{" "}
            {contacts.length === 0 && !contactsLoading && (
              <>
                Add people under{" "}
                <Link href="/contacts" className="underline">
                  Contacts
                </Link>
                .
              </>
            )}
          </p>
        </label>
      </div>

      {/* Borrowed hand loans can run either way, so the user picks. Money you
          lend is always ad-hoc, and bank / card-EMI loans always have a fixed
          instalment, so neither shows this. Locked in edit mode — switching it
          after cash has moved would strand the existing entries. */}
      {(source === "HAND_FORMAL" || source === "BANK") && !isLent && (
        <fieldset className="rounded-lg border p-3">
          <legend className="px-1 text-xs font-medium">Repayment</legend>
          <div className="space-y-2">
            {(
              [
                {
                  value: "EMI" as const,
                  label: "Fixed EMI",
                  hint: "A set instalment on a schedule, split by the reducing-balance formula.",
                },
                // A term loan whose instalment falls every cycle. Not a card
                // loan: that bills a fixed instalment on the statement cycle.
                ...(kind === "CREDIT_CARD_LOAN"
                  ? []
                  : [
                      {
                        value: "EQUAL_PRINCIPAL" as const,
                        label: "Equal principal — the instalment falls each time",
                        hint: "Every instalment repays the same amount of principal plus the interest for the days on the balance. The bank's schedule shows a different amount each month.",
                      },
                    ]),
                {
                  value: "AD_HOC" as const,
                  label:
                    source === "BANK"
                      ? "Bullet — interest only, principal anytime"
                      : "Interest + principal as it goes",
                  hint:
                    source === "BANK"
                      ? "Gold loans and overdrafts: interest accrues on the balance and is settled on a cadence, and you repay principal whenever you like."
                      : "Pay whatever interest is agreed on each due date, and reduce the principal whenever you can.",
                },
              ]
            ).map((opt) => (
              <label key={opt.value} className="flex items-start gap-2">
                <input
                  type="radio"
                  name="repaymentMode"
                  className="mt-0.5"
                  checked={repaymentMode === opt.value}
                  // Once the loan exists it can move between the two
                  // instalment schedules, but not into or out of bullet.
                  disabled={
                    editing &&
                    (opt.value === "AD_HOC" || editingLoan?.repaymentMode === "AD_HOC")
                  }
                  onChange={() => setRepaymentMode(opt.value)}
                />
                <span className="text-xs">
                  <span className="font-medium">{opt.label}</span>
                  <span className="mt-0.5 block text-[11px] text-muted-foreground">
                    {opt.hint}
                  </span>
                </span>
              </label>
            ))}
          </div>
          {editing && (
            <p className="mt-2 text-[11px] text-muted-foreground">
              {editingLoan?.repaymentMode === "AD_HOC"
                ? "Can't be changed once the loan exists — it would strand the payments already recorded against it."
                : "A fixed EMI and equal principal can be swapped — the payments already recorded stay as they are. A loan can't become a bullet loan once it exists."}
            </p>
          )}
        </fieldset>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="block">
          <span className="text-xs font-medium">Principal (₹)</span>
          <AmountInput value={principal} onChange={setPrincipal} />
        </label>
        <label className="block">
          <span className="text-xs font-medium">Started on</span>
          <DateInput value={startedAt} onChange={(e) => setStartedAt(e.target.value)} />
        </label>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <label className="block">
          <span className="text-xs font-medium">Interest rate (% p.a.)</span>
          <div className="relative">
            <Input
              type="text"
              inputMode="decimal"
              value={interestRate}
              onChange={(e) =>
                setInterestRate(e.target.value.replace(/[^\d.]/g, ""))
              }
              placeholder="e.g. 14"
              className="pr-7 tabular-nums"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground select-none"
            >
              %
            </span>
          </div>
        </label>
        {adHoc ? (
          <label className="block">
            <span className="text-xs font-medium">Interest settled</span>
            <NativeSelect
              value={interestCadence}
              onChange={(next) => setInterestCadence(next as LoanInterestCadence)}
              placeholder="— pick a cadence —"
              options={INTEREST_CADENCE_OPTIONS.map((c) => ({
                value: c.value,
                label: c.label,
              }))}
            />
          </label>
        ) : (
          <label className="block">
            <span className="text-xs font-medium">EMI cadence</span>
            <NativeSelect
              value={frequency}
              onChange={(next) => setFrequency(next as LoanFrequency)}
              options={FREQUENCY_OPTIONS.map((f) => ({ value: f.value, label: f.label }))}
            />
          </label>
        )}
        <label className="block">
          {/* Ad-hoc loans are pinned to a monthly cycle server-side, so the
              tenure is a plain month count there. */}
          <span className="text-xs font-medium">
            {adHoc ? "Term (months)" : `Tenure (${tenureUnit})`}
          </span>
          <Input
            type="number"
            min={1}
            value={tenure}
            onChange={(e) => setTenure(e.target.value)}
          />
        </label>
        {equalPrincipal && (
          <label className="block">
            <span className="text-xs font-medium">Principal per EMI (₹)</span>
            <AmountInput
              value={principalInstalment}
              onChange={setPrincipalInstalment}
              placeholder={epDefaultSlice ? String(epDefaultSlice) : "Auto"}
            />
          </label>
        )}
        {!adHoc && !equalPrincipal && (
          <label className="block">
            <span className="text-xs font-medium">EMI amount (₹)</span>
            <AmountInput
              value={emiAmount}
              onChange={setEmiAmount}
              placeholder={
                preview?.standardEmi ? String(Math.round(preview.standardEmi)) : "Auto"
              }
            />
          </label>
        )}
      </div>
      <p className="-mt-1 text-xs text-muted-foreground">
        {adHoc ? (
          adHocInterestHint ? (
            <>
              ≈ {formatINR(adHocInterestHint)} interest per settlement at{" "}
              {interestRate}% p.a. on the current principal — you&apos;ll enter the
              actual amount each time.
            </>
          ) : (
            <>
              Interest is entered as it changes hands, in whatever amount. The
              cadence only sets when it&apos;s next due.
            </>
          )
        ) : equalPrincipal ? (
          <>
            The principal every instalment repays; the interest for the days
            on the balance is added to it. Leave it blank to spread the balance
            evenly over the tenure.
            {tenure && frequency !== "MONTHLY" && totalLoanMonths > 0 && (
              <> · {tenure} {tenureUnit} = {totalLoanMonths} months total</>
            )}
          </>
        ) : (
          <>
            Leave EMI blank to use the standard reducing-balance calculation.
            {tenure && frequency !== "MONTHLY" && totalLoanMonths > 0 && (
              <> · {tenure} {tenureUnit} = {totalLoanMonths} months total</>
            )}
          </>
        )}
      </p>

      {takesFirstDue && (
        <div className="space-y-1">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="text-xs font-medium">
                First EMI on{" "}
                <span className="font-normal text-muted-foreground">(optional)</span>
              </span>
              <DateInput
                value={firstDue}
                onChange={(e) => setFirstDueDate(e.target.value)}
              />
            </label>
            <label className="block">
              <span className="text-xs font-medium">Last EMI on</span>
              <DateInput
                key={maturityNonce}
                value={lastEmiOn}
                onChange={(e) => onLastEmiChange(e.target.value)}
              />
            </label>
          </div>
          <p className="text-xs text-muted-foreground">
            {firstDue ? (
              <>
                EMIs begin on {formatDate(firstDue)}, not one{" "}
                {tenureUnit.replace(/s$/, "")} after the start, and the tenure
                counts instalments from there.{" "}
                {preEmiAdded > 0
                  ? `${formatINR(preEmiAdded)} of interest for the time before it is added to the loan.`
                  : offersPreEmiInterest
                    ? "Interest for the time before it is added to the loan only when you tick the box below."
                    : "Interest for the time before it is not added to the loan here."}{" "}
                The last EMI date and the tenure follow each other.{" "}
                <button
                  type="button"
                  onClick={() => setFirstDueDate("")}
                  className="font-medium text-primary underline-offset-2 hover:underline"
                >
                  Clear the date
                </button>
              </>
            ) : (
              <>
                Leave the first EMI date empty when it falls one{" "}
                {tenureUnit.replace(/s$/, "")} after the start. Set it when the
                EMIs begin later, as on a loan with a moratorium. The last EMI
                date and the tenure follow each other.
              </>
            )}
          </p>
        </div>
      )}

      {(source === "CARD_EMI" || kind === "CREDIT_CARD_LOAN") && (
        <div className="space-y-1">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="text-xs font-medium">GST on interest (%)</span>
              <div className="relative">
                <Input
                  type="text"
                  inputMode="decimal"
                  value={gstOnInterest}
                  onChange={(e) =>
                    setGstOnInterest(e.target.value.replace(/[^\d.]/g, ""))
                  }
                  placeholder="18"
                  className="pr-7 tabular-nums"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground select-none"
                >
                  %
                </span>
              </div>
            </label>
            <label className="block">
              <span className="text-xs font-medium">
                Credit card
                {kind === "CREDIT_CARD_LOAN" && (
                  <span className="text-muted-foreground"> (optional)</span>
                )}
              </span>
              <div className="mt-1">
                <NativeSelect
                  value={cardId}
                  onChange={setCardId}
                  options={[
                    ...(kind === "CREDIT_CARD_LOAN"
                      ? [{ value: "", label: "— None (standalone loan account) —" }]
                      : []),
                    ...creditCards.map((c) => ({ value: c.id, label: c.name })),
                  ]}
                  disabled={!!lockedCardId}
                />
              </div>
            </label>
          </div>
          <p className="text-xs text-muted-foreground">
            {source === "CARD_EMI"
              ? "The principal will be subtracted from this card's available limit until the EMI is paid off."
              : kind === "CREDIT_CARD_LOAN" && !cardId
                ? "Standalone loan: the linked card is optional. Enable the override below and set the statement day + grace period the loan bills on."
                : "Each EMI is billed on this card's monthly statement. Due dates follow the card's statement date + grace period."}
          </p>
          {kind === "CREDIT_CARD_LOAN" && cardId && (() => {
            const c = creditCards.find((c) => c.id === cardId);
            if (!c) return null;
            const sd = loanStatementDate
              ? Number(loanStatementDate)
              : c.statementDate ?? null;
            const grace = loanGracePeriod
              ? Number(loanGracePeriod)
              : c.gracePeriod ?? 0;
            const balance = c.currentBalance ?? 0;
            const upcomingDue =
              sd != null
                ? nextStatementDueDate(new Date(), sd, grace)
                : null;
            if (balance <= 0 && !upcomingDue) return null;
            return (
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs space-y-1.5 dark:border-amber-400/30">
                <div className="font-medium text-amber-800 dark:text-amber-300">
                  Heads up — this card already has activity
                </div>
                {balance > 0 && (
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">
                      Current outstanding on {c.name}
                    </span>
                    <span className="font-semibold tabular-nums text-amber-700 dark:text-amber-400">
                      {formatINR(balance)}
                    </span>
                  </div>
                )}
                {upcomingDue && (
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">
                      Next statement due
                    </span>
                    <span className="tabular-nums">
                      {formatDate(upcomingDue)}
                    </span>
                  </div>
                )}
                <p className="pt-0.5 text-[10px] text-muted-foreground">
                  Loan EMIs land on the same statement{" "}
                  {balance > 0
                    ? "alongside the existing balance — both must be cleared by the due date."
                    : "as the card's regular spend."}
                </p>
              </div>
            );
          })()}
          {kind === "CREDIT_CARD_LOAN" && (hasSeparateLoanCard || !cardId) && (
            <div className="mt-2 space-y-2 rounded-lg border border-border bg-muted/30 p-3">
              {cardId ? (
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={hasSeparateLoanCard}
                    onChange={(e) => setHasSeparateLoanCard(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>
                    Loan has its own account / billing-cycle override
                    <span className="block text-[11px] text-muted-foreground">
                      Some banks (e.g. HDFC Insta Jumbo Loan) issue a separate
                      Account Number (AAN) for the loan with its own statement
                      cycle. Use this when the loan bills differently from the
                      parent card.
                    </span>
                  </span>
                </label>
              ) : (
                <p className="text-xs text-muted-foreground">
                  <strong className="font-medium text-foreground">
                    Standalone loan account.
                  </strong>{" "}
                  Enter the loan&apos;s billing cycle directly (statement day
                  is required so the next due date can be calculated).
                </p>
              )}
              <div className={cardId ? "space-y-2 pl-6" : "space-y-2"}>
                {/* Loan account number (AAN) is captured by the general
                    field at the top of the form. Here we only need the
                    separate billing cycle. */}
                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="text-xs font-medium">
                      Statement day (1–31)
                      {!cardId && (
                        <span className="text-destructive"> *</span>
                      )}
                    </span>
                    <Input
                      type="number"
                      min={1}
                      max={31}
                      value={loanStatementDate}
                      onChange={(e) => setLoanStatementDate(e.target.value)}
                      placeholder={
                        (() => {
                          const c = creditCards.find((c) => c.id === cardId);
                          return c?.statementDate != null
                            ? `card: ${c.statementDate}`
                            : "13";
                        })()
                      }
                    />
                  </label>
                  <label className="block">
                    <span className="text-xs font-medium">
                      Grace period (days)
                    </span>
                    <Input
                      type="number"
                      min={0}
                      max={60}
                      value={loanGracePeriod}
                      onChange={(e) => setLoanGracePeriod(e.target.value)}
                      placeholder={
                        (() => {
                          const c = creditCards.find((c) => c.id === cardId);
                          return c?.gracePeriod != null
                            ? `card: ${c.gracePeriod}`
                            : "20";
                        })()
                      }
                    />
                  </label>
                </div>
                {cardId && (
                  <p className="text-[11px] text-muted-foreground">
                    Leave blank to use the linked card&apos;s billing cycle.
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {offersPreEmiInterest && (
        <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={addPreEmiInterest}
              onChange={(e) => setAddPreEmiInterest(e.target.checked)}
            />
            <span className="text-sm">
              Interest is added to the loan before the first EMI
            </span>
          </label>
          {addPreEmiInterest ? (
            <label className="block">
              <span className="text-xs font-medium">Interest added (₹)</span>
              <AmountInput
                value={preEmiInterest}
                onChange={setPreEmiInterest}
                placeholder={preEmiEstimate > 0 ? String(preEmiEstimate) : "0"}
              />
              <p className="mt-1 text-[11px] text-muted-foreground">
                Take it from the bank&apos;s schedule: the balance its first EMI
                starts from, less the principal.{" "}
                {preEmiEstimate > 0
                  ? `Left blank, ${formatINR(preEmiEstimate)} is used: ${Number(interestRate) || 0}% on the principal from the start date until the first EMI's ${tenureUnit.replace(/s$/, "")} begins. `
                  : ""}
                {Number(principal) > 0 && preEmiAdded > 0
                  ? `The EMIs are worked on ${formatINR(epBalance)}.`
                  : ""}
              </p>
            </label>
          ) : (
            <p className="text-[11px] text-muted-foreground">
              Tick this when the EMIs begin later and the bank adds the interest
              of the time before them to the loan, so its schedule starts from
              more than the principal.
            </p>
          )}
        </div>
      )}

      {epPreview && (
        <div className="rounded-lg border border-primary/30 bg-primary/5 p-3 text-xs space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">First instalment</span>
            <span className="font-semibold text-base text-foreground tabular-nums">
              {formatINR(epPreview.first)}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Last instalment</span>
            <span className="tabular-nums">{formatINR(epPreview.last)}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Total interest</span>
            <span className="tabular-nums">{formatINR(epPreview.totalInterest)}</span>
          </div>
          <div className="flex items-center justify-between border-t border-primary/20 pt-1.5 mt-1.5">
            <span className="text-muted-foreground">Total payable</span>
            <span className="font-medium tabular-nums">
              {formatINR(epPreview.totalPayable)}
            </span>
          </div>
          <p className="text-[10px] text-muted-foreground pt-1">
            {formatINR(epPreview.slice)} of principal every instalment plus
            interest at {Number(interestRate) || 0}% p.a. for the actual days on{" "}
            {formatINR(epBalance)}: {epPreview.cycles} instalments, the last on{" "}
            {formatDate(epPreview.lastOn)}.
            {tenure && Number(tenure) !== epPreview.cycles
              ? ` That is ${Math.abs(Number(tenure) - epPreview.cycles)} ${
                  epPreview.cycles < Number(tenure) ? "fewer" : "more"
                } than the ${Number(tenure)} ${tenureUnit} entered.`
              : ""}
          </p>
        </div>
      )}

      {preview && (
        <div className="rounded-lg border border-primary/30 bg-primary/5 p-3 text-xs space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">
              {FREQUENCY_OPTIONS.find((f) => f.value === frequency)?.label} EMI
            </span>
            <span className="font-semibold text-base text-foreground tabular-nums">
              {formatINR(preview.emi)}
              {preview.typed && (
                <span className="ml-1 text-[10px] font-normal text-muted-foreground">
                  · as you entered
                </span>
              )}
            </span>
          </div>
          {preview.cycles > 0 && (
            <>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Total interest</span>
                <span className="tabular-nums">{formatINR(preview.totalInterest)}</span>
              </div>
              {preview.totalGst > 0 && (
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Total GST on interest</span>
                  <span className="tabular-nums">{formatINR(preview.totalGst)}</span>
                </div>
              )}
              <div className="flex items-center justify-between border-t border-primary/20 pt-1.5 mt-1.5">
                <span className="text-muted-foreground">Total payable</span>
                <span className="font-medium tabular-nums">
                  {formatINR(preview.totalPayable)}
                </span>
              </div>
            </>
          )}
          <p className="text-[10px] text-muted-foreground pt-1">
            {!preview.typed ? (
              <>
                Standard reducing-balance EMI ({Number(interestRate)}% p.a. ·{" "}
                {Number(tenure)} {tenureUnit}
                {preview.totalGst > 0 ? ` · ${gstOnInterest}% GST on interest` : ""}).
              </>
            ) : preview.cycles === 0 ? (
              <>
                {formatINR(preview.emi)} does not cover the interest of one{" "}
                {tenureUnit.replace(/s$/, "")} at {Number(interestRate)}% p.a., so
                the balance would never come down. The standard EMI for{" "}
                {Number(tenure)} {tenureUnit} is {formatINR(preview.standardEmi)}.
              </>
            ) : Math.abs(preview.cycles - Number(tenure)) <= 1 ? (
              <>
                Your EMI over {Number(tenure)} {tenureUnit} at{" "}
                {Number(interestRate)}% p.a. The standard reducing-balance EMI is{" "}
                {formatINR(preview.standardEmi)}.
              </>
            ) : (
              <>
                At {formatINR(preview.emi)} and {Number(interestRate)}% p.a. the
                loan clears in {preview.cycles} instalments
                {payoffOn ? `, the last on ${formatDate(payoffOn)}` : ""}:{" "}
                {Math.abs(Number(tenure) - preview.cycles)}{" "}
                {preview.cycles < Number(tenure) ? "fewer" : "more"} than the{" "}
                {Number(tenure)} {tenureUnit} entered. The standard EMI for{" "}
                {Number(tenure)} {tenureUnit} is {formatINR(preview.standardEmi)}.
              </>
            )}
          </p>
        </div>
      )}

      {source !== "CARD_EMI" && kind === "GOLD" && (
        <div className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium">Pledged gold items</span>
            <button
              type="button"
              className="inline-flex items-center gap-1 text-[11px] underline text-muted-foreground hover:text-foreground"
              onClick={() => setGoldItems((rows) => [...rows, NEW_GOLD_ROW()])}
            >
              <Plus className="h-3 w-3" /> Add item
            </button>
          </div>
          <div className="space-y-1.5">
            {goldItems.map((row, i) => (
              <div key={i} className="grid grid-cols-12 gap-1.5">
                <Input
                  className="col-span-12 sm:col-span-4"
                  value={row.name}
                  onChange={(e) =>
                    setGoldItems((rows) =>
                      rows.map((r, j) => (j === i ? { ...r, name: e.target.value } : r))
                    )
                  }
                  placeholder="e.g. Bangle, Coin, Chain"
                  maxLength={80}
                />
                <Input
                  className="col-span-3 sm:col-span-2"
                  type="number"
                  min={1}
                  value={row.quantity}
                  onChange={(e) =>
                    setGoldItems((rows) =>
                      rows.map((r, j) => (j === i ? { ...r, quantity: e.target.value } : r))
                    )
                  }
                  placeholder="Qty"
                  aria-label="Quantity"
                />
                <div className="col-span-4 sm:col-span-3">
                  {/* Grams — a weight, not a currency: no ₹ prefix, no
                      lakh/crore grouping, and up to 3 decimals (jewellers
                      quote to the milligram). */}
                  <div className="relative">
                    <Input
                      type="text"
                      inputMode="decimal"
                      value={row.weightGrams}
                      onChange={(e) => {
                        let v = e.target.value.replace(/[^\d.]/g, "");
                        const dot = v.indexOf(".");
                        if (dot !== -1) {
                          v =
                            v.slice(0, dot + 1) +
                            v.slice(dot + 1).replace(/\./g, "");
                          const [ip, dp] = v.split(".");
                          if (dp.length > 3) v = `${ip}.${dp.slice(0, 3)}`;
                        }
                        setGoldItems((rows) =>
                          rows.map((r, j) =>
                            j === i ? { ...r, weightGrams: v } : r
                          )
                        );
                      }}
                      placeholder="grams / piece"
                      aria-label="Weight in grams"
                      className="pr-7 tabular-nums"
                    />
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground select-none"
                    >
                      g
                    </span>
                  </div>
                </div>
                <Input
                  className="col-span-3 sm:col-span-2"
                  type="number"
                  min={1}
                  max={24}
                  value={row.purity}
                  onChange={(e) =>
                    setGoldItems((rows) =>
                      rows.map((r, j) => (j === i ? { ...r, purity: e.target.value } : r))
                    )
                  }
                  placeholder="Karat"
                  aria-label="Purity (karat)"
                />
                {goldItems.length > 1 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="col-span-2 sm:col-span-1"
                    onClick={() =>
                      setGoldItems((rows) => rows.filter((_, j) => j !== i))
                    }
                    aria-label="Remove item"
                  >
                    <Trash2 className="h-4 w-4 text-destructive" />
                  </Button>
                ) : (
                  <div className="col-span-2 sm:col-span-1" />
                )}
              </div>
            ))}
          </div>
          {totalGoldGrams > 0 && (
            <p className="text-[10px] text-muted-foreground">
              Total pledged: {totalGoldGrams.toFixed(3)} g across{" "}
              {goldItemsPayload.reduce((s, g) => s + g.quantity, 0)} item(s)
            </p>
          )}
          <p className="text-[10px] text-muted-foreground">
            Karat: 24 = pure, 22 = jewellery, 18 = ornament. Weight is per single piece.
          </p>
        </div>
      )}

      {source === "BANK" && (
        <>
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium">Upfront charges</span>
              <button
                type="button"
                className="inline-flex items-center gap-1 text-[11px] underline text-muted-foreground hover:text-foreground"
                onClick={() =>
                  setChargeRows((rows) => [...rows, { label: "", amount: "" }])
                }
              >
                <Plus className="h-3 w-3" /> Add line
              </button>
            </div>
            <div className="space-y-1.5">
              {chargeRows.map((row, i) => (
                <div key={i} className="flex gap-2">
                  <Input
                    value={row.label}
                    onChange={(e) =>
                      setChargeRows((rows) =>
                        rows.map((r, j) => (j === i ? { ...r, label: e.target.value } : r))
                      )
                    }
                    placeholder="e.g. Insurance premium"
                    maxLength={60}
                    className="flex-1 min-w-0"
                  />
                  <div className="w-32 sm:w-44">
                    <AmountInput
                      value={row.amount}
                      onChange={(next) =>
                        setChargeRows((rows) =>
                          rows.map((r, j) => (j === i ? { ...r, amount: next } : r))
                        )
                      }
                      placeholder="0"
                    />
                  </div>
                  {chargeRows.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() =>
                        setChargeRows((rows) => rows.filter((_, j) => j !== i))
                      }
                      aria-label="Remove charge"
                    >
                      <Trash2 className="h-4 w-4 text-destructive" />
                    </Button>
                  )}
                </div>
              ))}
            </div>
            {principalNum > 0 && (
              <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Loan principal</span>
                  <span className="tabular-nums">{formatINR(principalNum)}</span>
                </div>
                {chargesTotal > 0 && (
                  <div className="flex items-center justify-between text-destructive">
                    <span>− Upfront charges</span>
                    <span className="tabular-nums">{formatINR(chargesTotal)}</span>
                  </div>
                )}
                <div className="flex items-center justify-between border-t border-border pt-1.5 mt-1 font-medium">
                  <span>Disbursed to your account</span>
                  <span className="tabular-nums">{formatINR(disbursedAmount)}</span>
                </div>
                <p className="text-[10px] text-muted-foreground pt-1">
                  {preEmiAdded > 0 ? (
                    <>
                      Outstanding starts at {formatINR(principalNum + preEmiAdded)} —
                      the principal plus {formatINR(preEmiAdded)} of interest added
                      before the first EMI.
                    </>
                  ) : (
                    <>
                      Outstanding starts at the full principal — interest accrues on{" "}
                      {formatINR(principalNum)}, not the disbursed amount.
                    </>
                  )}
                </p>
              </div>
            )}
          </div>
        </>
      )}

      {(source === "BANK" || source === "HAND_FORMAL") &&
        (!isExisting || editing) && (
          <label className="block">
            <span className="text-xs font-medium">
              {editing
                ? "Linked bank account"
                : isLent
                  ? "Paid from (bank account)"
                  : source === "HAND_FORMAL"
                    ? "Received into (bank account)"
                    : "Disbursed into (bank account)"}
            </span>
            <div className="mt-1">
              {/* No `amount`: this links the account rather than posting
                  against a typed figure, so nothing is greyed out. */}
              <FundingSourcePicker
                value={accountSource}
                onChange={setAccountSource}
                kinds={["BANK"]}
                direction={!editing && isLent ? "out" : "in"}
                placeholder="Pick a bank account"
              />
            </div>
            {!editing && source === "HAND_FORMAL" && (
              <p className="mt-1 text-[11px] text-muted-foreground">
                {isLent
                  ? "Saves an EXPENSE transaction for the amount you handed over. Leave blank to track the receivable only."
                  : "Saves an INCOME transaction for the borrowed amount on this account. Leave blank to track only the liability."}
              </p>
            )}
            {editing && !isExisting && (
              <p className="mt-1 text-[11px] text-muted-foreground">
                {source === "BANK"
                  ? "Disbursement and any upfront charges already posted to the current account will move with this change."
                  : isLent
                    ? "The expense transaction already posted to the current account will move with this change."
                    : "The income transaction already posted to the current account will move with this change."}
              </p>
            )}
          </label>
        )}

      {source !== "CARD_EMI" && (
        <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={isExisting}
              onChange={(e) => setIsExisting(e.target.checked)}
            />
            <span className="text-sm">
              {isLent
                ? "Already given (don't create an expense transaction)"
                : source === "BANK"
                  ? "Already disbursed (don't create a disbursement transaction)"
                  : "Already received (don't create an income transaction)"}
            </span>
          </label>
          {!editing && isExisting && (
            <label className="block">
              <span className="text-xs font-medium">
                {isLent ? "Current principal outstanding (₹)" : "Current outstanding (₹)"}
              </span>
              <AmountInput
                value={outstanding}
                onChange={setOutstanding}
                placeholder={principalNum > 0 ? String(principalNum) : "Same as principal"}
              />
              <p className="mt-1 text-[11px] text-muted-foreground">
                Leave blank if no payments yet.{" "}
                {outstanding !== "" && Number(outstanding) === 0
                  ? "Loan will be marked as paid and closed automatically."
                  : isLent
                    ? "Enter the principal still to come back to you."
                    : equalPrincipal
                      ? "Enter the balance the bank's schedule starts from. It can be more than the principal when the interest of the months before the first EMI was added to the loan."
                      : "Enter the remaining balance after EMIs already paid."}
              </p>
            </label>
          )}
          {editing &&
            source === "BANK" &&
            isExisting !== editingLoan!.isExisting && (
              <p className="text-[11px] text-muted-foreground">
                {isExisting
                  ? "Saving will remove the auto-created disbursement (and any upfront charges) on the linked account."
                  : "Saving will create a disbursement transaction (and an upfront-charges expense, if any) on the linked account."}
              </p>
            )}
        </div>
      )}

      {/* Card EMIs are always treated as already-existing (the purchase
          expense is recorded elsewhere), so there's no "existing?" toggle —
          but a plan you've already been paying down has a reduced balance.
          Let the user enter it; blank means a brand-new conversion at full
          principal. */}
      {source === "CARD_EMI" && !editing && (
        <label className="block">
          <span className="text-xs font-medium">Current outstanding (₹)</span>
          <AmountInput
            value={outstanding}
            onChange={setOutstanding}
            placeholder={principalNum > 0 ? String(principalNum) : "Same as principal"}
          />
          <p className="mt-1 text-[11px] text-muted-foreground">
            {outstanding !== "" && Number(outstanding) === 0
              ? "EMI will be marked as paid and closed automatically."
              : "Leave blank for a brand-new EMI. For one you've already been paying, enter the balance remaining after the EMIs paid so far."}
          </p>
        </label>
      )}

      {editing && (
        <label className="block">
          <span className="text-xs font-medium">Current outstanding (₹)</span>
          <AmountInput
            value={outstanding}
            onChange={setOutstanding}
            placeholder={principalNum > 0 ? String(principalNum) : ""}
          />
          <p className="mt-1 text-[11px] text-muted-foreground">
            Editing this overrides the running balance — repayments already
            recorded won&apos;t be touched.
          </p>
        </label>
      )}

      <DescriptionField
        value={notes}
        onChange={setNotes}
        label="Notes"
        maxLength={500}
      />

      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  );
});
