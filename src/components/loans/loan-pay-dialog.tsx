"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import useSWR from "swr";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DateInput } from "@/components/ui/date-input";
import { AmountInput } from "@/components/ui/amount-input";
import { DescriptionField } from "@/components/ui/description-field";
import { FundingSourcePicker } from "@/components/shared/funding-source-picker";
import {
  ContactRepaymentToggle,
  contactChargeType,
} from "@/components/shared/contact-repayment-toggle";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { mutateBalances } from "@/lib/mutate-balances";
import { fundingSourceIds } from "@/lib/funding-sources";
import { useFundingSources } from "@/lib/use-funding-sources";
import { formatINR, formatDate } from "@/lib/utils";
import {
  splitPayment,
  calculateEMI,
  cyclesPerYear,
  type LoanFrequency,
} from "@/lib/loan-math";
import { isEmiPrepayment, isInstalmentAmount } from "@/lib/loan-accrual";
import { TIMING } from "@/lib/timing";
import { fetcher } from "@/lib/swr-fetcher";

export type LoanForPayment = {
  id: string;
  lender: string;
  outstanding: number;
  emiAmount: number | null;
  interestRate: number | null;
  gstOnInterest: number | null;
  frequency: LoanFrequency | null;
};


export function LoanPayDialog({
  loan,
  onClose,
  onPaid,
}: {
  loan: LoanForPayment | null;
  onClose: () => void;
  onPaid?: () => void | Promise<void>;
}) {
  const today = new Date().toISOString().slice(0, 10);
  const [amount, setAmount] = useState("");
  const [overrideSplit, setOverrideSplit] = useState(false);
  // A payment on top of the schedule: it brings the balance down but the
  // instalment that is due stays due.
  const [extraPayment, setExtraPayment] = useState(false);
  const [principalPortion, setPrincipalPortion] = useState("");
  const [interestPortion, setInterestPortion] = useState("");
  const [gstPortion, setGstPortion] = useState("");
  const [paidAt, setPaidAt] = useState(today);
  // "account:<id>" | "contact:<id>" | "" — see src/lib/funding-sources.ts
  const [source, setSource] = useState("");
  // When a contact paid: true → "I'll repay them" (raises a USER_OWES
  // charge on their page); false → gift, history only.
  const [oweContactBack, setOweContactBack] = useState(true);
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Only for the contact's name on the toggle — the picker fetches the same
  // key itself, so SWR dedupes this into that request.
  const { contacts } = useFundingSources({
    enabled: loan !== null,
    withCards: false,
    withContacts: true,
  });
  const pickedContactId = fundingSourceIds(source).contactId;
  const pickedContactName =
    contacts.find((c) => c.id === pickedContactId)?.name ?? null;

  // Pre-fill the amount when the dialog opens so a one-tap "Confirm"
  // posts the standard EMI. Capped at outstanding so the last (smaller)
  // EMI doesn't overpay.
  const loanId = loan?.id;
  useEffect(() => {
    if (!loanId || !loan) return;
    const suggested = Math.round(
      loan.emiAmount != null
        ? Math.min(loan.emiAmount, loan.outstanding)
        : loan.outstanding,
    );
    /* eslint-disable react-hooks/set-state-in-effect -- form hydration on dialog open */
    setAmount(suggested > 0 ? String(suggested) : "");
    setOverrideSplit(false);
    setExtraPayment(false);
    setPrincipalPortion("");
    setInterestPortion("");
    setGstPortion("");
    setNotes("");
    setOweContactBack(true);
    setError(null);
    setPaidAt(today);
    /* eslint-enable react-hooks/set-state-in-effect */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loanId]);

  const amt = Number(amount) || (loan?.emiAmount ?? 0);
  const freq: LoanFrequency = loan?.frequency ?? "MONTHLY";

  // Interest accrued between the last settled date and the payment date, from
  // the server so the preview can't drift from what /pay actually records.
  // Keyed on the date only — the accrual doesn't depend on how much is being
  // paid, so typing an amount re-amortizes locally instead of refetching.
  const { data: accrual } = useSWR<{
    timeAware: boolean;
    anchor: string | null;
    days: number | null;
    cycleDays: number | null;
    interest: number;
    gst: number;
    payoff?: number;
    remainingCycles: number | null;
    nextDueDate?: string | null;
    // Equal-principal loans: the principal every instalment repays, the
    // instalment on file, and whether the date falls where a payment counts
    // as that instalment.
    equalPrincipal?: {
      slice: number;
      instalment: number | null;
      inWindow: boolean;
    } | null;
  }>(
    loan ? `/api/loans/${loan.id}/accrual?asOf=${paidAt}` : null,
    fetcher,
  );

  // Falls back to the formula split while the accrual is in flight, and for
  // card EMIs, where the issuer's per-cycle interest is fixed and the server
  // returns that same formula split anyway.
  //
  // An equal-principal loan splits the instalment that is due the other way
  // round — its fixed slice is principal and the rest is interest; an extra
  // payment goes wholly to principal; and any other amount settles the
  // interest accrued so far first. Same rules as /pay.
  const ep = accrual?.equalPrincipal ?? null;
  const epExtra = !!ep && extraPayment && amt > 0 && amt < (loan?.outstanding ?? 0);
  const epScheduled =
    !!ep &&
    !extraPayment &&
    ep.inWindow &&
    ep.slice > 0 &&
    amt >= ep.slice &&
    isInstalmentAmount(amt, ep.instalment);
  const suggestion =
    epExtra
      ? { interest: 0, gst: 0, principal: amt }
      : ep && epScheduled
      ? { interest: Math.round((amt - ep.slice) * 100) / 100, gst: 0, principal: ep.slice }
      : ep && accrual
        ? { interest: Math.min(amt, accrual.interest), gst: 0, principal: 0 }
        : accrual && loan
      ? { interest: accrual.interest, gst: accrual.gst, principal: 0 }
      : loan && amt > 0
        ? splitPayment(
            loan.outstanding,
            loan.interestRate ?? 0,
            Math.min(loan.emiAmount ?? amt, amt),
            freq,
            loan.gstOnInterest ?? null,
          )
        : { interest: 0, principal: 0, gst: 0 };
  const suggestedPrincipal = Math.max(
    0,
    Math.round(
      Math.min(
        loan?.outstanding ?? 0,
        amt - suggestion.interest - suggestion.gst,
      ) * 100,
    ) / 100,
  );
  const newOutstanding = Math.max(0, (loan?.outstanding ?? 0) - suggestedPrincipal);
  // Same policy as the server: only a prepayment re-amortizes — the tenure
  // stays, the instalment shrinks. A scheduled EMI payment leaves the
  // instalment alone, so no "New EMI" row is previewed for it.
  const prepaying = isEmiPrepayment({
    amount: amt,
    emiAmount: loan?.emiAmount ?? null,
    cyclesCovered:
      accrual?.days != null && accrual.cycleDays
        ? accrual.days / accrual.cycleDays
        : 1,
  });
  const newEmi =
    prepaying && accrual?.timeAware && accrual.remainingCycles && newOutstanding > 0
      ? calculateEMI(
          newOutstanding,
          loan?.interestRate ?? 0,
          accrual.remainingCycles,
          freq,
        )
      : null;
  const overpaying =
    accrual?.timeAware === true &&
    accrual.payoff != null &&
    amt > accrual.payoff + 1;

  async function submit() {
    if (!loan) return;
    setError(null);
    const amt = Number(amount);
    if (!amt || amt <= 0) {
      setError("Enter an amount");
      return;
    }
    const { accountId, contactId } = fundingSourceIds(source);
    if (!accountId && !contactId) {
      setError("Pick an account, or the contact who paid");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch(`/api/loans/${loan.id}/pay`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          amount: amt,
          paidAt,
          accountId,
          paidByContactId: contactId,
          memberChargeType: contactId ? contactChargeType(oweContactBack) : undefined,
          principalPortion:
            overrideSplit && principalPortion ? Number(principalPortion) : null,
          interestPortion:
            overrideSplit && interestPortion ? Number(interestPortion) : null,
          gstPortion:
            overrideSplit && gstPortion ? Number(gstPortion) : null,
          extraPayment: extraPayment || undefined,
          notes: notes.trim() || undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) setError(body.error ?? "Failed");
      else {
        // Surface the 3-day grace window when this payment closed the
        // loan — it's the user's only chance to undo a wrong final
        // amount before the row goes immutable.
        if (body.outstanding === 0) {
          toast.success("Loan closed", {
            description: `You have ${TIMING.loanEmiGraceDays} days to edit or delete this final EMI from the transactions list if needed.`,
          });
        } else if (body.nextInstalment != null) {
          // Equal principal: the instalment is different every cycle, so say
          // what the next one comes to.
          toast.success(extraPayment ? "Extra payment recorded" : "Instalment paid", {
            description: `Next instalment ${formatINR(body.nextInstalment)}${
              body.nextDueDate ? ` on ${formatDate(body.nextDueDate)}` : ""
            }.`,
          });
        } else if (body.emiAmount != null && body.emiAmount !== loan.emiAmount) {
          // The instalment moved. Say so — otherwise the next dialog opens
          // pre-filled with a different number and it looks like a bug.
          toast.success("Payment recorded", {
            description: `EMI recalculated to ${formatINR(body.emiAmount)} · tenure unchanged.`,
          });
        } else {
          toast.success("EMI paid");
        }
        await onPaid?.();
        await mutateBalances();
        onClose();
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={loan !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="w-[min(36rem,calc(100%-2rem))]">
        <DialogHeader>
          <DialogTitle>Record EMI payment</DialogTitle>
        </DialogHeader>
        {loan && (
          <div className="space-y-3">
            <div className="text-sm text-muted-foreground">
              Outstanding on <strong>{loan.lender}</strong>:{" "}
              {formatINR(loan.outstanding)}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-xs font-medium">Total paid (₹)</span>
                <AmountInput
                  value={amount}
                  onChange={setAmount}
                  placeholder={
                    loan.emiAmount != null
                      ? String(Math.round(loan.emiAmount))
                      : "EMI amount"
                  }
                  autoFocus
                />
              </label>
              <label className="block">
                <span className="text-xs font-medium">Date</span>
                <DateInput
                  value={paidAt}
                  onChange={(e) => setPaidAt(e.target.value)}
                />
              </label>
            </div>
            <label className="flex items-start gap-2 text-xs">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={extraPayment}
                onChange={(e) => setExtraPayment(e.target.checked)}
              />
              <span>
                <span className="font-medium">Extra payment</span>{" "}
                <span className="text-muted-foreground">
                  — on top of the schedule. It brings the balance down, and{" "}
                  {accrual?.nextDueDate
                    ? `the instalment due on ${formatDate(accrual.nextDueDate)} stays due.`
                    : "the instalment that is due stays due."}
                </span>
              </span>
            </label>
            {amt > 0 && (
              <div className="rounded-lg border border-primary/30 bg-primary/5 p-3 text-xs space-y-1.5">
                <div className="flex items-center justify-between font-medium text-foreground">
                  <span>
                    {epExtra
                      ? "Auto-split (extra payment)"
                      : epScheduled
                      ? "Auto-split (scheduled instalment)"
                      : accrual?.timeAware
                        ? "Auto-split (interest first)"
                        : "Auto-split (reducing balance)"}
                  </span>
                  <button
                    type="button"
                    className="text-[11px] font-normal underline text-muted-foreground"
                    onClick={() => setOverrideSplit((v) => !v)}
                  >
                    {overrideSplit ? "Use auto-split" : "Override"}
                  </button>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">
                    Interest
                    {epExtra
                      ? ""
                      : epScheduled
                      ? accrual?.cycleDays
                        ? ` · ${accrual.cycleDays} days`
                        : ""
                      : accrual?.timeAware && accrual.days != null
                        ? ` · ${accrual.days} ${accrual.days === 1 ? "day" : "days"}`
                        : ""}
                  </span>
                  <span className="tabular-nums">
                    {formatINR(suggestion.interest)}
                  </span>
                </div>
                {suggestion.gst > 0 && (
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">
                      GST on interest
                    </span>
                    <span className="tabular-nums">
                      {formatINR(suggestion.gst)}
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Principal</span>
                  <span className="tabular-nums">
                    {formatINR(suggestedPrincipal)}
                  </span>
                </div>
                <div className="flex items-center justify-between border-t border-primary/20 pt-1.5 font-medium text-foreground">
                  <span>New outstanding</span>
                  <span className="tabular-nums">
                    {formatINR(newOutstanding)}
                  </span>
                </div>
                {newEmi != null && newEmi !== Math.round(loan.emiAmount ?? 0) && (
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">
                      New EMI · tenure unchanged
                    </span>
                    <span className="tabular-nums">{formatINR(newEmi)}</span>
                  </div>
                )}
                {overpaying && accrual?.payoff != null && (
                  <p className="text-[11px] text-destructive pt-1">
                    That&apos;s more than this loan owes. Pay{" "}
                    {formatINR(accrual.payoff)} to close it in full.
                  </p>
                )}
                <p className="text-[10px] text-muted-foreground pt-1">
                  {epExtra
                    ? "An extra payment goes wholly to principal. The interest for the days before it is charged with the next instalment, which is worked out again on the lower balance."
                    : epScheduled && ep
                    ? `Every instalment on this loan repays ${formatINR(ep.slice)} of principal. The rest of what you pay is the interest for the cycle.`
                    : accrual?.timeAware && accrual.anchor && accrual.days != null
                    ? `Interest accrued from ${formatDate(accrual.anchor)} to ${formatDate(paidAt)} at ${loan.interestRate ?? 0}% p.a.${
                        suggestion.gst > 0 ? ` + GST ${loan.gstOnInterest}%` : ""
                      }. Remaining is principal.`
                    : `Interest = outstanding × ${((loan.interestRate ?? 0) / cyclesPerYear(freq)).toFixed(3)}%${
                        suggestion.gst > 0 ? ` + GST ${loan.gstOnInterest}%` : ""
                      }. Remaining is principal.`}
                </p>
              </div>
            )}

            {overrideSplit && (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <label className="block">
                  <span className="text-xs font-medium">Principal</span>
                  <AmountInput
                    value={principalPortion}
                    onChange={setPrincipalPortion}
                    placeholder={String(suggestedPrincipal)}
                  />
                </label>
                <label className="block">
                  <span className="text-xs font-medium">Interest</span>
                  <AmountInput
                    value={interestPortion}
                    onChange={setInterestPortion}
                    placeholder={String(suggestion.interest)}
                  />
                </label>
                <label className="block">
                  <span className="text-xs font-medium">GST</span>
                  <AmountInput
                    value={gstPortion}
                    onChange={setGstPortion}
                    placeholder={String(suggestion.gst)}
                  />
                </label>
              </div>
            )}
            <label className="block">
              <span className="text-xs font-medium">Pay from</span>
              <div className="mt-1">
                <FundingSourcePicker
                  value={source}
                  onChange={setSource}
                  direction="out"
                  kinds={["BANK", "WALLET", "CASH", "CONTACT"]}
                  amount={amt}
                />
              </div>
            </label>
            {pickedContactId && (
              <ContactRepaymentToggle
                contactName={pickedContactName}
                value={oweContactBack}
                onChange={setOweContactBack}
              />
            )}
            <DescriptionField
              value={notes}
              onChange={setNotes}
              label="Notes"
              maxLength={200}
            />
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={submitting}>
            Confirm
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Self-contained Pay button + dialog for use on the loan detail page.
 * Refreshes the server-rendered route on success so the page picks up
 * the new outstanding, schedule, and payment history. Also auto-opens
 * when the page is loaded with `?pay=1` (used by Pay shortcuts on the
 * dashboard / notifications dues lists).
 */
export function LoanPayButton({
  loan,
  className,
}: {
  loan: LoanForPayment;
  className?: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [open, setOpen] = useState(false);
  const [consumed, setConsumed] = useState(false);

  useEffect(() => {
    if (consumed) return;
    if (searchParams.get("pay") !== "1") return;
    /* eslint-disable react-hooks/set-state-in-effect -- one-shot URL trigger */
    setConsumed(true);
    setOpen(true);
    /* eslint-enable react-hooks/set-state-in-effect */
    const params = new URLSearchParams(searchParams.toString());
    params.delete("pay");
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [searchParams, consumed, pathname, router]);

  return (
    <>
      <Button onClick={() => setOpen(true)} className={className}>
        Pay EMI
      </Button>
      <LoanPayDialog
        loan={open ? loan : null}
        onClose={() => setOpen(false)}
        onPaid={() => router.refresh()}
      />
    </>
  );
}
