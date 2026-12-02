"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DateInput } from "@/components/ui/date-input";
import { AmountInput } from "@/components/ui/amount-input";
import { DescriptionField } from "@/components/ui/description-field";
import { FundingSourcePicker } from "@/components/shared/funding-source-picker";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { mutateBalances } from "@/lib/mutate-balances";
import { fundingSourceIds } from "@/lib/funding-sources";
import { formatINR } from "@/lib/utils";


/**
 * Focused dialog for paying down a credit-card bill. Source = any non-card
 * account; destination is fixed to the card's companion account so the
 * transfer auto-tags to the matching CardStatement (or — for manual
 * overrides without a materialised statement — counts as an untagged
 * payment that the dashboard / notifications net out via
 * untaggedPaymentsToCard).
 *
 * Points / cashback: a payment app or the card's own rewards can pay part
 * of the bill. Then "Amount" is what the payment clears on the card, the
 * points cover part of it and the account pays the rest — the transfer
 * carries what left the account plus `rewardAmount`.
 */
export function PayBillDialog({
  open,
  onClose,
  cardName,
  toAccountId,
  outstanding,
  dueDate,
  contextLabel,
}: {
  open: boolean;
  onClose: () => void;
  cardName: string;
  toAccountId: string;
  outstanding: number;
  dueDate?: string | null;
  contextLabel?: string | null;
}) {
  const router = useRouter();
  const today = useMemo(() => new Date().toISOString().slice(0, 10), []);
  // The card's own companion account can't pay its own bill.
  const excludeAccountIds = useMemo(() => [toAccountId], [toAccountId]);

  // "account:<id>" | "" — see src/lib/funding-sources.ts
  const [source, setSource] = useState("");
  const [amount, setAmount] = useState("");
  const [usedPoints, setUsedPoints] = useState(false);
  const [points, setPoints] = useState("");
  const [date, setDate] = useState(today);
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    /* eslint-disable react-hooks/set-state-in-effect -- reset on open */
    setSource("");
    setAmount(outstanding > 0 ? String(outstanding) : "");
    setUsedPoints(false);
    setPoints("");
    setDate(today);
    setNotes(
      contextLabel ? `Bill payment · ${contextLabel}` : `Bill payment · ${cardName}`,
    );
    setError(null);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [open, outstanding, today, contextLabel, cardName]);

  // "Amount" is what the payment clears; points / cashback pay part of it
  // and the account the rest.
  const reward = usedPoints ? Math.max(0, Math.round((Number(points) || 0) * 100) / 100) : 0;
  const fromAccountAmt = Math.round(((Number(amount) || 0) - reward) * 100) / 100;

  async function submit() {
    setError(null);
    const fromAccountId = fundingSourceIds(source).accountId;
    if (!fromAccountId) return setError("Pick the account to pay from.");
    const amt = Number(amount);
    if (!amt || amt <= 0) return setError("Enter a payment amount.");
    if (reward > 0 && fromAccountAmt <= 0) {
      return setError("Points can't cover the whole payment here — the account has to pay at least part of it.");
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/transfers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          fromAccountId,
          toAccountId,
          amount: fromAccountAmt,
          ...(reward > 0 ? { rewardAmount: reward } : {}),
          date,
          notes: notes.trim() || undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        setError(body.error ?? "Failed");
        return;
      }
      const viaPoints = reward > 0 ? ` · ${formatINR(reward)} from points / cashback` : "";
      toast.success(
        amt >= outstanding
          ? `Bill paid in full${viaPoints}`
          : `Paid ${formatINR(amt)}${viaPoints} · ${formatINR(outstanding - amt)} remaining`,
      );
      await mutateBalances();
      router.refresh();
      onClose();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Pay {cardName} bill</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            {contextLabel ? `${contextLabel} · ` : ""}
            <span className="font-medium text-foreground tabular-nums">
              {formatINR(outstanding)} due
            </span>
            {dueDate ? ` by ${new Date(dueDate).toLocaleDateString("en-IN")}` : ""}
          </p>
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="text-xs font-medium">
                {usedPoints ? "Total cleared (₹)" : "Amount (₹)"}
              </span>
              <AmountInput value={amount} onChange={setAmount} autoFocus />
              {outstanding > 0 && Number(amount) > 0 && Number(amount) < outstanding && (
                <span className="mt-1 block text-[11px] text-muted-foreground">
                  Partial · {formatINR(outstanding - Number(amount))} will remain
                </span>
              )}
            </label>
            <label className="block">
              <span className="text-xs font-medium">Date</span>
              <DateInput value={date} onChange={(e) => setDate(e.target.value)} />
            </label>
          </div>
          {usedPoints ? (
            <div className="rounded-lg border bg-muted/30 p-3 space-y-2">
              <label className="block">
                <span className="text-xs font-medium">Points / cashback used (₹)</span>
                <AmountInput value={points} onChange={setPoints} placeholder="0" />
              </label>
              {reward > 0 && fromAccountAmt > 0 ? (
                <p className="text-[11px] text-muted-foreground">
                  Clears {formatINR(Number(amount) || 0)} on the card —{" "}
                  <span className="font-medium text-foreground">
                    {formatINR(fromAccountAmt)} from the account
                  </span>{" "}
                  + {formatINR(reward)} points / cashback, recorded as Cashback / Rewards income on
                  the card.
                </p>
              ) : reward > 0 ? (
                <p className="text-[11px] text-destructive">
                  More than the total — the account has to pay at least part of it.
                </p>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  Reward points or app cashback that paid part of this bill. The account pays
                  the rest.
                </p>
              )}
              <button
                type="button"
                className="text-[11px] text-muted-foreground underline underline-offset-2"
                onClick={() => {
                  setUsedPoints(false);
                  setPoints("");
                }}
              >
                No points used
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="text-xs font-medium text-primary underline-offset-2 hover:underline"
              onClick={() => setUsedPoints(true)}
            >
              ＋ Used points or cashback?
            </button>
          )}
          <label className="block">
            <span className="text-xs font-medium">Pay from</span>
            <div className="mt-1">
              <FundingSourcePicker
                value={source}
                onChange={setSource}
                enabled={open}
                direction="out"
                kinds={["BANK", "WALLET", "CASH"]}
                amount={Math.max(0, fromAccountAmt)}
                excludeAccountIds={excludeAccountIds}
              />
            </div>
          </label>
          <DescriptionField
            value={notes}
            onChange={setNotes}
            label="Notes"
            maxLength={200}
          />
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={submitting}>
            {submitting ? "Paying…" : "Pay"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
