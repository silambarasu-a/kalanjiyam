"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import useSWR, { mutate as globalMutate } from "swr";
import { toast } from "sonner";
import { Plus, Trash2, Landmark, Banknote, Receipt, HandCoins } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LoanForm, type LoanFormHandle } from "@/components/loans/loan-form";
import { LoanPayDialog } from "@/components/loans/loan-pay-dialog";
import { LoanSettleDialog } from "@/components/loans/loan-settle-dialog";
import { ConfirmPopover } from "@/components/ui/confirm-popover";
import { formatINR, formatDate } from "@/lib/utils";
import {
  advanceByCycle,
  amortizationScheduleFixedEmi,
  cyclesBetween,
  earlyPayoffSchedule,
  monthsPerCycle,
  type LoanFrequency,
} from "@/lib/loan-math";
import { remainingCycles } from "@/lib/loan-accrual";
import {
  formatInterestCadence,
  type LoanInterestCadence,
} from "@/lib/hand-loan-interest";
import { MoneyValue, ToneBadge } from "@/components/ui/money-tone";
import { fetcher } from "@/lib/swr-fetcher";

type GoldItem = {
  id: string;
  name: string;
  quantity: number;
  weightGrams: number;
  purity: number | null;
  notes: string | null;
};

type Loan = {
  id: string;
  kind: string;
  source: "BANK" | "HAND_FORMAL" | "CARD_EMI";
  direction: "BORROWED" | "LENT";
  repaymentMode: "EMI" | "AD_HOC" | "EQUAL_PRINCIPAL";
  lender: string;
  counterparty: string;
  loanAccountNumber: string | null;
  memberContact: { id: string; name: string; relationship: string | null } | null;
  principal: number;
  outstanding: number;
  interestSettled: number;
  principalSettled: number;
  interestRate: number | null;
  gstOnInterest: number | null;
  emiAmount: number | null;
  /** Equal-principal loans: the principal every instalment repays. */
  principalInstalment: number | null;
  firstDueDate: string | null;
  tenure: number | null;
  frequency: LoanFrequency | null;
  interestCadence: LoanInterestCadence | null;
  startedAt: string;
  maturityAt: string | null;
  nextDueDate: string | null;
  active: boolean;
  card: { id: string; name: string } | null;
  account: { id: string; name: string } | null;
  goldItems?: GoldItem[];
};

const FREQUENCY_LABEL: Record<LoanFrequency, { tenureUnit: string; emi: string }> = {
  MONTHLY: { tenureUnit: "mo", emi: "monthly" },
  QUARTERLY: { tenureUnit: "qtr", emi: "quarterly" },
  HALF_YEARLY: { tenureUnit: "half-yr", emi: "half-yearly" },
  YEARLY: { tenureUnit: "yr", emi: "yearly" },
};


function computeEmiProgress(
  l: Pick<
    Loan,
    | "principal"
    | "outstanding"
    | "tenure"
    | "emiAmount"
    | "interestRate"
    | "frequency"
    | "repaymentMode"
    | "maturityAt"
    | "principalInstalment"
    | "startedAt"
    | "firstDueDate"
    | "nextDueDate"
  >,
): { paid: number; total: number; left: number } | null {
  // An ad-hoc loan has no instalments to count. Rendering "3 of 12 paid" from
  // a fabricated EMI would describe a schedule that doesn't exist.
  if (l.repaymentMode === "AD_HOC") return null;
  const freq = l.frequency ?? "MONTHLY";
  // Equal principal: one slice of principal per instalment, so what is left is
  // the balance in slices; what is paid is how far the due date has moved on
  // from the first one. Same counts as the detail page.
  if (l.repaymentMode === "EQUAL_PRINCIPAL") {
    if (!l.principalInstalment || l.principalInstalment <= 0) return null;
    const left = l.outstanding > 0 ? Math.ceil(l.outstanding / l.principalInstalment) : 0;
    const first = l.firstDueDate
      ? new Date(l.firstDueDate)
      : advanceByCycle(new Date(l.startedAt), freq, 1);
    const paid = l.nextDueDate
      ? Math.max(0, cyclesBetween(first, new Date(l.nextDueDate), freq))
      : Math.max(0, (l.tenure ?? left) - left);
    return { paid, total: paid + left, left };
  }
  if (!l.tenure || !l.emiAmount || l.emiAmount <= 0) return null;
  // Counted from the balance at the instalment on file, same as the loan
  // detail page — the two must agree. The EMI is fixed under the pay route's
  // policy (only a prepayment re-amortizes it), so the honest count is "how
  // many EMIs until the balance clears". Calendar distance to maturity is
  // only the fallback, for an EMI that can't amortize the balance.
  const calendarLeft = l.maturityAt
    ? Math.min(l.tenure, remainingCycles(new Date(), new Date(l.maturityAt), freq))
    : l.tenure;
  const left =
    l.outstanding > 0
      ? amortizationScheduleFixedEmi(
          l.outstanding,
          l.interestRate ?? 0,
          l.emiAmount,
          freq,
        ).length || calendarLeft
      : 0;
  // An EMI above the one the tenure produces clears the loan in fewer
  // instalments; count against those, as the detail page does.
  const total =
    earlyPayoffSchedule(
      l.principal,
      l.interestRate ?? 0,
      l.emiAmount,
      l.tenure,
      freq,
    )?.length ?? l.tenure;
  return { paid: Math.max(0, total - left), total, left };
}

const SOURCE_META = {
  BANK: { label: "Bank loans", Icon: Landmark, emptyHint: "Add your first bank loan." },
  HAND_FORMAL: {
    label: "Hand loans",
    Icon: Banknote,
    emptyHint: "Money you borrowed from someone, with or without a fixed EMI.",
  },
  CARD_EMI: {
    label: "Card EMI",
    Icon: Receipt,
    emptyHint:
      "Convert a credit card purchase to EMI. Principal reduces the card's available limit.",
  },
} as const;

const LENT_META = {
  label: "Money lent out",
  Icon: HandCoins,
  emptyHint:
    "Money you gave out. Collect interest on your own cadence and reduce the principal whenever they pay back.",
} as const;

export function LoansView({
  source,
  direction = "BORROWED",
}: {
  source: "BANK" | "HAND_FORMAL" | "CARD_EMI";
  direction?: "BORROWED" | "LENT";
}) {
  const isLent = direction === "LENT";
  const meta = isLent ? LENT_META : SOURCE_META[source];
  // Hand loans are split across two routes, so the list is filtered by
  // direction and each side gets its own SWR key.
  const listKey =
    source === "HAND_FORMAL"
      ? `/api/loans?source=${source}&direction=${direction}`
      : `/api/loans?source=${source}`;
  const { data, isLoading } = useSWR<{ loans: Loan[] }>(listKey, fetcher);
  // The sibling side's count, purely so the toggle can show both numbers —
  // that's what makes the lent list discoverable without a second nav item.
  const { data: siblingData } = useSWR<{ loans: Loan[] }>(
    source === "HAND_FORMAL"
      ? `/api/loans?source=${source}&direction=${isLent ? "BORROWED" : "LENT"}`
      : null,
    fetcher,
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [payLoan, setPayLoan] = useState<Loan | null>(null);
  const [settleLoan, setSettleLoan] = useState<Loan | null>(null);
  const loanFormRef = useRef<LoanFormHandle>(null);
  const [loanFormBusy, setLoanFormBusy] = useState(false);

  const refreshList = async () => {
    await globalMutate((k) => typeof k === "string" && k.startsWith("/api/loans"));
  };

  const allLoans = data?.loans ?? [];
  const activeLoans = allLoans.filter((l) => l.active);
  const closedCount = allLoans.length - activeLoans.length;

  const activeOutstanding = activeLoans.reduce((s, l) => s + l.outstanding, 0);
  const activePrincipal = activeLoans.reduce((s, l) => s + l.principal, 0);
  const activeRepaid = Math.max(0, activePrincipal - activeOutstanding);
  const interestSettled = allLoans.reduce((s, l) => s + (l.interestSettled ?? 0), 0);
  // Normalise EMIs to a monthly figure so loans with mixed frequencies
  // can be compared on a single line.
  const monthlyCommitment = activeLoans.reduce((s, l) => {
    if (l.emiAmount == null) return s;
    const months = monthsPerCycle(l.frequency ?? "MONTHLY");
    return s + l.emiAmount / months;
  }, 0);

  return (
    <div className="space-y-6">
      {source === "HAND_FORMAL" && (
        <div className="inline-flex rounded-lg border bg-card p-1 text-sm">
          <DirectionTab
            href="/loans/hand"
            label="Borrowed"
            count={isLent ? siblingData?.loans.length : allLoans.length}
            active={!isLent}
          />
          <DirectionTab
            href="/loans/hand/lent"
            label="Lent"
            count={isLent ? allLoans.length : siblingData?.loans.length}
            active={isLent}
          />
        </div>
      )}

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{meta.label}</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {activeOutstanding > 0
              ? isLent
                ? `${formatINR(activeOutstanding)} still to come back to you`
                : `${formatINR(activeOutstanding)} outstanding across active loans`
              : isLent
                ? "Nothing outstanding"
                : "No outstanding balance"}
          </p>
        </div>
        <Button onClick={() => setCreateOpen(true)} className="gap-2">
          <Plus className="h-4 w-4" />
          {isLent
            ? "New loan given"
            : source === "CARD_EMI"
              ? "Convert to EMI"
              : "New loan"}
        </Button>
      </div>

      {allLoans.length > 0 && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <StatCard
            label={isLent ? "Receivable" : "Outstanding"}
            value={formatINR(activeOutstanding)}
            hint={
              activePrincipal > 0
                ? `of ${formatINR(activePrincipal)} principal`
                : undefined
            }
            tone={activeOutstanding > 0 ? "outstanding" : "settled"}
          />
          {isLent ? (
            <StatCard
              label="Interest received"
              value={interestSettled > 0 ? formatINR(interestSettled) : "—"}
              hint={
                interestSettled > 0 ? "recorded to date" : "Nothing collected yet"
              }
              tone="settled"
            />
          ) : (
            <StatCard
              label="Monthly EMI"
              value={monthlyCommitment > 0 ? formatINR(Math.round(monthlyCommitment)) : "—"}
              hint={
                monthlyCommitment > 0
                  ? `across ${activeLoans.length} loan${activeLoans.length === 1 ? "" : "s"}`
                  : "No EMI on file"
              }
            />
          )}
          <StatCard
            label={isLent ? "Principal recovered" : "Repaid"}
            value={formatINR(activeRepaid)}
            hint={
              activePrincipal > 0
                ? `${Math.round((activeRepaid / activePrincipal) * 100)}% of active principal`
                : undefined
            }
            tone="settled"
          />
          <StatCard
            label="Active loans"
            value={String(activeLoans.length)}
            hint={
              closedCount > 0
                ? `${closedCount} closed`
                : allLoans.length > 0
                  ? "All open"
                  : undefined
            }
          />
        </div>
      )}

      {isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {(data?.loans ?? []).map((l) => {
          // Measured against the principal — except on an equal-principal
          // loan whose balance was raised above it (interest added before the
          // instalments begin), where it is everything being repaid.
          const repayBase =
            l.repaymentMode === "EQUAL_PRINCIPAL"
              ? Math.max(l.principal, l.principalSettled + l.outstanding)
              : l.principal;
          const paid = repayBase - l.outstanding;
          const pct = repayBase > 0 ? Math.min(100, (paid / repayBase) * 100) : 0;
          const emiProgress = computeEmiProgress(l);
          return (
            <div
              key={l.id}
              className="relative rounded-xl border bg-card p-5 space-y-3 transition-colors hover:bg-muted/30"
            >
              {/* Stretched link covers the whole card. Body content uses
                  pointer-events-none so taps fall through to the link;
                  action buttons override with pointer-events-auto so they
                  stay clickable. Avoids the iOS Safari hit-test bug that
                  breaks z-indexed nested anchors. */}
              <Link
                href={`/loans/${l.id}`}
                aria-label={`View ${l.counterparty}`}
                className="absolute inset-0 z-0 rounded-xl focus-visible:outline-2 focus-visible:outline-primary focus-visible:outline-offset-2"
              />
              <div className="relative flex items-start justify-between gap-3 pointer-events-none">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <meta.Icon className="h-4 w-4 text-primary shrink-0" />
                    <h3 className="truncate font-semibold">{l.counterparty}</h3>
                    {!l.active && (
                      <span className="text-[10px] uppercase tracking-widest text-muted-foreground">
                        closed
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    {l.kind} · started {formatDate(l.startedAt)}
                    {l.card ? ` · on ${l.card.name}` : ""}
                    {l.tenure
                      ? l.repaymentMode === "AD_HOC"
                        ? ` · ${l.tenure}mo term`
                        : ` · ${l.tenure}${FREQUENCY_LABEL[l.frequency ?? "MONTHLY"].tenureUnit}`
                      : ""}
                  </div>
                  {l.loanAccountNumber && (
                    <div className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                      A/c {l.loanAccountNumber}
                    </div>
                  )}
                  {l.memberContact && (
                    <div className="mt-1 text-[11px]">
                      <span className="rounded-full bg-muted px-2 py-0.5 text-muted-foreground">
                        {l.memberContact.name}
                        {l.memberContact.relationship
                          ? ` · ${l.memberContact.relationship}`
                          : ""}
                      </span>
                    </div>
                  )}
                  {l.kind === "GOLD" && l.goldItems && l.goldItems.length > 0 && (
                    <div className="mt-1 text-[11px] text-amber-700 dark:text-amber-400">
                      {l.goldItems.reduce((s, g) => s + g.quantity, 0)} gold item(s) ·{" "}
                      {l.goldItems
                        .reduce((s, g) => s + g.weightGrams * g.quantity, 0)
                        .toFixed(3)}{" "}
                      g pledged
                    </div>
                  )}
                </div>
                <div className="flex gap-1 shrink-0 pointer-events-auto">
                  {l.active &&
                    (l.repaymentMode === "AD_HOC" ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setSettleLoan(l)}
                      >
                        {l.direction === "LENT" ? "Record receipt" : "Settle"}
                      </Button>
                    ) : (
                      <Button size="sm" variant="outline" onClick={() => setPayLoan(l)}>
                        Pay
                      </Button>
                    ))}
                  {/* Closed loans are permanent — DELETE is API-blocked
                      anyway, so hide the button entirely to avoid a
                      misleading affordance. */}
                  {l.active && (
                    <ConfirmPopover
                      title={`Delete "${l.counterparty}"?`}
                      description="The loan and its payment history will be removed. This cannot be undone."
                      confirmLabel="Delete"
                      busyLabel="Deleting…"
                      onConfirm={async () => {
                        const res = await fetch(`/api/loans/${l.id}`, {
                          method: "DELETE",
                        });
                        if (!res.ok) {
                          const body = await res.json().catch(() => ({}));
                          toast.error(body.error ?? "Failed");
                          throw new Error(body.error ?? "Failed");
                        }
                        toast.success("Loan deleted");
                        refreshList();
                      }}
                      trigger={
                        <Button variant="ghost" size="icon" aria-label="Delete">
                          <Trash2 className="h-4 w-4 text-destructive" />
                        </Button>
                      }
                    />
                  )}
                </div>
              </div>
              <div className="relative pointer-events-none">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">
                      {l.direction === "LENT" ? "Receivable" : "Outstanding"}
                    </span>
                    <ToneBadge
                      tone={l.outstanding > 0 ? "outstanding" : "settled"}
                      label={
                        l.outstanding > 0
                          ? "Active"
                          : l.active
                            ? // outstanding 0 while still open is a real state on
                              // an ad-hoc loan: principal back, interest pending.
                              "Interest pending"
                            : "Cleared"
                      }
                    />
                  </div>
                  <span className="text-[10px] text-muted-foreground">
                    {formatINR(paid)}{" "}
                    {l.direction === "LENT" ? "recovered" : "paid"} of{" "}
                    {formatINR(repayBase)}
                  </span>
                </div>
                <MoneyValue
                  tone={l.outstanding > 0 ? "outstanding" : "settled"}
                  value={formatINR(l.outstanding)}
                  className="text-2xl font-semibold mt-1"
                  icon={false}
                />
                <div className="mt-2 h-1.5 w-full rounded-full bg-muted overflow-hidden">
                  <div
                    className="h-full bg-primary transition-all"
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
              {l.repaymentMode === "AD_HOC" ? (
                <div className="relative pointer-events-none text-xs text-muted-foreground">
                  {l.interestRate
                    ? `Interest ${formatInterestCadence(l.interestCadence).toLowerCase()} · ${l.interestRate}% p.a.`
                    : "Interest-free"}
                  {l.interestSettled > 0
                    ? ` · ${formatINR(l.interestSettled)} ${
                        l.direction === "LENT" ? "received" : "paid"
                      }`
                    : ""}
                </div>
              ) : (
                l.emiAmount != null && (
                  <div className="relative pointer-events-none text-xs text-muted-foreground">
                    {l.repaymentMode === "EQUAL_PRINCIPAL" ? (
                      <>Next instalment {formatINR(l.emiAmount)}</>
                    ) : (
                      <>
                        {FREQUENCY_LABEL[l.frequency ?? "MONTHLY"].emi[0].toUpperCase() +
                          FREQUENCY_LABEL[l.frequency ?? "MONTHLY"].emi.slice(1)}{" "}
                        EMI {formatINR(l.emiAmount)}
                      </>
                    )}
                    {l.interestRate ? ` · ${l.interestRate}% p.a.` : ""}
                  </div>
                )
              )}
              {emiProgress && (
                <div className="relative pointer-events-none text-[11px] text-muted-foreground tabular-nums">
                  {emiProgress.paid} of {emiProgress.total}{" "}
                  {l.repaymentMode === "EQUAL_PRINCIPAL" ? "instalments" : "EMIs"} paid
                  {l.active && emiProgress.left > 0
                    ? ` · ${emiProgress.left} left`
                    : ""}
                </div>
              )}
            </div>
          );
        })}
        {(data?.loans ?? []).length === 0 && !isLoading && (
          <div className="col-span-full rounded-xl border border-dashed bg-card p-8 text-center text-sm text-muted-foreground">
            {meta.emptyHint}
          </div>
        )}
      </div>

      <Dialog open={createOpen} onOpenChange={(o) => !o && setCreateOpen(false)}>
        <DialogContent className="w-[min(36rem,calc(100%-2rem))]">
          <DialogHeader>
            <DialogTitle>
              {isLent
                ? "New loan given"
                : source === "CARD_EMI"
                  ? "Convert a purchase to EMI"
                  : "New loan"}
            </DialogTitle>
          </DialogHeader>
          <LoanForm
            ref={loanFormRef}
            source={source}
            direction={direction}
            onSaved={() => setCreateOpen(false)}
            onSubmittingChange={setLoanFormBusy}
          />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => loanFormRef.current?.submit()} disabled={loanFormBusy}>
              {loanFormBusy ? "Saving…" : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <LoanPayDialog
        loan={payLoan}
        onClose={() => setPayLoan(null)}
        onPaid={refreshList}
      />

      <LoanSettleDialog
        loan={settleLoan}
        onClose={() => setSettleLoan(null)}
        onSaved={refreshList}
      />
    </div>
  );
}

function DirectionTab({
  href,
  label,
  count,
  active,
}: {
  href: string;
  label: string;
  count: number | undefined;
  active: boolean;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={`rounded-md px-3 py-1.5 font-medium transition-colors ${
        active
          ? "bg-primary text-primary-foreground"
          : "text-muted-foreground hover:text-foreground"
      }`}
    >
      {label}
      {count != null && (
        <span className="ml-1.5 tabular-nums opacity-70">({count})</span>
      )}
    </Link>
  );
}

function StatCard({
  label,
  value,
  hint,
  tone = "muted",
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: "muted" | "outstanding" | "settled";
}) {
  const valueClass =
    tone === "outstanding"
      ? "text-foreground"
      : tone === "settled"
        ? "text-emerald-700 dark:text-emerald-400"
        : "";
  return (
    <div className="rounded-lg border bg-card p-4">
      <div className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
        {label}
      </div>
      <div className={`mt-1 text-xl font-semibold tabular-nums ${valueClass}`}>
        {value}
      </div>
      {hint && (
        <div className="mt-0.5 text-[11px] text-muted-foreground">{hint}</div>
      )}
    </div>
  );
}
