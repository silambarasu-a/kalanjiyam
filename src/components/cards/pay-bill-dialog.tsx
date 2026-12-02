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
 * of the bill. "Amount" is always what left the account; with points on,
 * the rest of the bill is taken as points / cashback (editable) and the
 * transfer carries it as `rewardAmount`.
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
  // null = the bill minus what the account paid.
  const [points, setPoints] = useState<string | null>(null);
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
    setPoints(null);
    setDate(today);
    setNotes(
      contextLabel ? `Bill payment · ${contextLabel}` : `Bill payment · ${cardName}`,
    );
    setError(null);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [open, outstanding, today, contextLabel, cardName]);

  const r2 = (n: number) => Math.round(n * 100) / 100;
  // "Amount" is what left the account. With points on, what it leaves of
  // the bill is taken as points / cashback unless the user types a figure.
  const amt = Number(amount) || 0;
  const billGap = usedPoints && amt > 0 ? r2(Math.max(0, outstanding - amt)) : 0;
  const reward = !usedPoints ? 0 : points === null ? billGap : r2(Math.max(0, Number(points) || 0));
  const cleared = r2(amt + reward);
  const remaining = r2(outstanding - cleared);

  async function submit() {
    setError(null);
    const fromAccountId = fundingSourceIds(source).accountId;
    if (!fromAccountId) return setError("Pick the account to pay from.");
    if (!amt || amt <= 0) {
      return setError(usedPoints ? "Enter what the account paid." : "Enter a payment amount.");
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/transfers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          fromAccountId,
          toAccountId,
          amount: amt,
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
        remaining <= 0.005
          ? `Bill paid in full${viaPoints}`
          : `Paid ${formatINR(cleared)}${viaPoints} · ${formatINR(remaining)} remaining`,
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
                {usedPoints ? "Paid from account (₹)" : "Amount (₹)"}
              </span>
              <AmountInput value={amount} onChange={setAmount} autoFocus />
              {outstanding > 0 && amt > 0 && remaining > 0.005 && (
                <span className="mt-1 block text-[11px] text-muted-foreground">
                  Partial · {formatINR(remaining)} will remain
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
                <AmountInput
                  value={points ?? (billGap > 0 ? String(billGap) : "")}
                  onChange={(v) => setPoints(v)}
                  placeholder="0"
                />
              </label>
              {points === null && billGap > 0 ? (
                <p className="text-[11px] text-muted-foreground">
                  The bill is {formatINR(outstanding)} and the account pays {formatINR(amt)}, so the{" "}
                  <span className="font-medium text-foreground">{formatINR(billGap)}</span> difference
                  is taken as points / cashback — Cashback / Rewards income on the card.
                </p>
              ) : reward > 0 && amt > 0 ? (
                <p className="text-[11px] text-muted-foreground">
                  Clears{" "}
                  <span className="font-medium text-foreground">{formatINR(cleared)}</span> on the
                  card — {formatINR(amt)} from the account + {formatINR(reward)} points / cashback,
                  recorded as Cashback / Rewards income on the card.
                  {outstanding > 0 && cleared - outstanding > 0.005
                    ? ` That's ${formatINR(r2(cleared - outstanding))} more than the bill.`
                    : ""}
                </p>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  {outstanding > 0
                    ? `Enter what the account paid above — the rest of the ${formatINR(outstanding)} bill is taken as points / cashback.`
                    : "Reward points or app cashback used with this payment."}
                </p>
              )}
              {points !== null && billGap > 0 && reward !== billGap && (
                <button
                  type="button"
                  className="block text-[11px] font-medium text-primary underline-offset-2 hover:underline"
                  onClick={() => setPoints(null)}
                >
                  Use the difference ({formatINR(billGap)})
                </button>
              )}
              <button
                type="button"
                className="text-[11px] text-muted-foreground underline underline-offset-2"
                onClick={() => {
                  setUsedPoints(false);
                  setPoints(null);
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
                amount={amt}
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
