import Link from "next/link";
import { notFound } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { canAccessRecord } from "@/lib/permissions";
import { formatINR, formatDate } from "@/lib/utils";
import {
  amortizationSchedule,
  amortizationScheduleFixedEmi,
  calculateEMI,
  cyclesBetween,
  earlyPayoffSchedule,
  equalPrincipalSchedule,
  loanTotals,
  scheduleTotals,
  splitPayment,
  advanceByCycle,
  type LoanFrequency,
} from "@/lib/loan-math";
import {
  accrualAnchor,
  accrueCycleInterest,
  equalPrincipalAccrued,
  equalPrincipalDue,
  remainingCycles,
} from "@/lib/loan-accrual";
import {
  LoanBalanceChart,
  type BalancePoint,
} from "@/components/loans/loan-balance-chart";
import {
  LoanPaymentHistory,
  type LoanPaymentRow,
} from "@/components/loans/loan-payment-history";
import { LoanPayButton } from "@/components/loans/loan-pay-dialog";
import { LoanSettleButton } from "@/components/loans/loan-settle-dialog";
import { LoanWriteOffButton } from "@/components/loans/loan-write-off-button";
import { LoanEditButton } from "@/components/loans/loan-edit-button";
import { counterpartyName } from "@/lib/loan-direction";
import {
  formatInterestCadence,
  interestExpectedSince,
} from "@/lib/hand-loan-interest";
import { AttachmentList } from "@/components/attachments/attachment-list";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs";
import { nextStatementDueDate } from "@/lib/statement-period";
import { TIMING, ONE_DAY_MS } from "@/lib/timing";

const SOURCE_PATH = {
  BANK: "/loans/bank",
  HAND_FORMAL: "/loans/hand",
  CARD_EMI: "/loans/card-emi",
} as const;

const SOURCE_LABEL = {
  BANK: "Bank loans",
  HAND_FORMAL: "Hand loans",
  CARD_EMI: "Card EMI",
} as const;

const FREQUENCY_LABEL = {
  MONTHLY: "Monthly",
  QUARTERLY: "Quarterly",
  HALF_YEARLY: "Half-yearly",
  YEARLY: "Yearly",
} as const;

const FREQUENCY_UNIT = {
  MONTHLY: "months",
  QUARTERLY: "quarters",
  HALF_YEARLY: "half-years",
  YEARLY: "years",
} as const;

type ChargeRow = { label: string; amount: number };

export default async function LoanDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const session = await auth();
  const loan = await prisma.loan.findUnique({
    where: { id },
    include: {
      account: { select: { id: true, name: true } },
      card: {
        select: {
          id: true,
          name: true,
          account: {
            select: { statementDate: true, gracePeriod: true },
          },
        },
      },
      lenderContact: { select: { id: true, name: true } },
      borrowerContact: { select: { id: true, name: true } },
      memberContact: { select: { id: true, name: true, relationship: true } },
      ownerUser: { select: { name: true } },
      goldItems: { orderBy: { createdAt: "asc" } },
    },
  });
  if (!loan || loan.workspaceId !== session?.user.activeWorkspaceId) notFound();
  if (!canAccessRecord(session, loan)) notFound();

  const [payments, ledger] = await Promise.all([
    prisma.transaction.findMany({
      where: { loanId: id, workspaceId: loan.workspaceId },
      orderBy: { date: "desc" },
      select: {
        id: true,
        type: true,
        kind: true,
        amount: true,
        date: true,
        description: true,
        // The persisted split — lets the history table classify each row the
        // same way the API's guards do, instead of re-deriving from type/kind.
        loanLedgerEntry: {
          select: { kind: true, principalAmount: true, interestAmount: true },
        },
        // Set when someone else covered this payment for the owner; the
        // history shows who, since no account of ours moved.
        paidByContact: { select: { name: true } },
      },
    }),
    prisma.loanLedgerEntry.findMany({
      where: { loanId: id },
      orderBy: [{ paidAt: "desc" }, { createdAt: "desc" }],
    }),
  ]);

  const isLent = loan.direction === "LENT";
  const isAdHoc = loan.repaymentMode === "AD_HOC";
  // Equal principal: a fixed slice of principal every instalment plus the
  // interest of the cycle, so there is no EMI — `emiAmount` holds the
  // instalment coming up.
  const isEqualPrincipal = loan.repaymentMode === "EQUAL_PRINCIPAL";
  const principalSlice =
    loan.principalInstalment != null ? Number(loan.principalInstalment) : 0;
  const counterparty = counterpartyName(loan);

  const principal = Number(loan.principal);
  const outstanding = Number(loan.outstanding);
  const totalRepaid = payments
    .filter((p) => (isLent ? p.type === "INCOME" : p.type === "EXPENSE"))
    .reduce((s, p) => s + Number(p.amount), 0);

  // Recorded, not back-derived: these are the amounts that actually changed
  // hands, which is the only knowable figure for an ad-hoc loan.
  const repaymentEntries = ledger.filter((e) => e.kind === "REPAYMENT");
  const interestSettled = repaymentEntries.reduce(
    (s, e) => s + Number(e.interestAmount) + Number(e.gstAmount),
    0,
  );
  const principalSettled = repaymentEntries.reduce(
    (s, e) => s + Number(e.principalAmount),
    0,
  );
  // What the repayments are measured against. The principal — except on an
  // equal-principal loan whose balance was raised above it (interest added
  // before the instalments begin): there it is everything being repaid, or
  // the progress bar would sit at zero until that interest was paid down.
  const repayBase = isEqualPrincipal
    ? Math.max(principal, principalSettled + outstanding)
    : principal;
  const paid = Math.max(0, repayBase - outstanding);
  const pct = repayBase > 0 ? Math.min(100, (paid / repayBase) * 100) : 0;
  const interestEstimate = isAdHoc
    ? interestExpectedSince({
        startedAt: loan.startedAt,
        annualRate: loan.interestRate == null ? null : Number(loan.interestRate),
        outstanding,
        entries: repaymentEntries.map((e) => ({
          paidAt: e.paidAt,
          principalAmount: Number(e.principalAmount),
          interestAmount: Number(e.interestAmount),
          periodTo: e.periodTo,
        })),
        asOf: new Date(),
      })
    : null;

  const chargeBreakdown =
    Array.isArray(loan.chargeBreakdown)
      ? (loan.chargeBreakdown as ChargeRow[])
      : [];

  const status = !loan.active
    ? { label: "Closed", tone: "text-muted-foreground" }
    : outstanding === 0
      ? isAdHoc
        ? // A real, intentional state on an ad-hoc loan: the principal is back
          // but interest may still be owed. Closing is an explicit action.
          {
            label: "Principal recovered · interest pending",
            tone: "text-amber-700 dark:text-amber-400",
          }
        : { label: "Cleared", tone: "text-emerald-700 dark:text-emerald-400" }
      : { label: "Active", tone: "text-primary" };

  const sourceKey = loan.source as keyof typeof SOURCE_PATH;
  const backPath = isLent ? "/loans/hand/lent" : SOURCE_PATH[sourceKey];
  const backLabel = isLent ? "Money lent out" : SOURCE_LABEL[sourceKey];
  const freqKey = (loan.frequency ?? "MONTHLY") as keyof typeof FREQUENCY_LABEL;

  // ── Lifetime cost + amortization (only when we have rate + tenure) ────
  const rate = loan.interestRate != null ? Number(loan.interestRate) : 0;
  const gstPct = loan.gstOnInterest != null ? Number(loan.gstOnInterest) : null;
  const tenure = loan.tenure ?? 0;
  const freq = freqKey as LoanFrequency;
  const emi =
    loan.emiAmount != null
      ? Number(loan.emiAmount)
      : calculateEMI(principal, rate, tenure, freq);

  // An ad-hoc loan has no amortization. This single gate switches off the
  // lifetime totals, the EMIs-paid counter, the upcoming-EMIs table, and the
  // foreclosure-savings callout — all of which would otherwise render a
  // schedule the two parties never agreed to.
  const hasSchedule = !isAdHoc && rate > 0 && tenure > 0 && emi > 0;

  // Calendar distance to maturity — only the FALLBACK cycle count now (see
  // below); kept because a mis-entered EMI can make the fixed-EMI walk
  // impossible. (`countPaidEmis` still earns its keep in the create/PATCH
  // routes, where it seeds nextDueDate for a loan entered mid-life.)
  const calendarCyclesRemaining = !hasSchedule
    ? 0
    : loan.maturityAt
      ? Math.min(tenure, remainingCycles(new Date(), loan.maturityAt, freq))
      : tenure;

  // Projected forward at the instalment actually on file, walked until the
  // balance clears — the EMI is fixed under the pay route's policy (only a
  // prepayment re-amortizes it), so the remaining cycle count falls out of
  // the walk rather than being read off the calendar. Re-deriving the EMI
  // from calendar-cycles-to-maturity (the old approach) showed a different
  // instalment than the one every payment actually charges, because real
  // loans never sit exactly on the formula's curve. Falls back to the
  // calendar-count re-amortization only when the stored EMI can't amortize
  // the balance at all (mis-entered EMI below the per-cycle interest).
  const fixedEmiSchedule =
    hasSchedule && outstanding > 0 && !isEqualPrincipal
      ? amortizationScheduleFixedEmi(outstanding, rate, emi, freq, gstPct)
      : [];
  // Equal principal: one slice per instalment from the next due date on, each
  // with the interest of its own cycle's days. The first carries whatever is
  // unsettled by its due date — after an extra payment that is not one plain
  // cycle on today's balance — which is the instalment on file.
  const equalPrincipalEntries = repaymentEntries.map((e) => ({
    paidAt: e.paidAt,
    periodTo: e.periodTo,
    interestAmount: Number(e.interestAmount),
    principalAmount: Number(e.principalAmount),
  }));
  const equalPrincipalRows =
    isEqualPrincipal && hasSchedule && outstanding > 0 && principalSlice > 0
      ? equalPrincipalSchedule({
          outstanding,
          annualRate: rate,
          principalInstalment: principalSlice,
          frequency: freq,
          firstDue: loan.nextDueDate ?? advanceByCycle(new Date(loan.startedAt), freq, 1),
          firstInterest: loan.nextDueDate
            ? equalPrincipalDue({
                outstanding,
                annualRate: rate,
                principalInstalment: principalSlice,
                startedAt: loan.startedAt,
                nextDueDate: loan.nextDueDate,
                frequency: freq,
                entries: equalPrincipalEntries,
              }).interest
            : undefined,
        })
      : [];
  const fullSchedule = isEqualPrincipal
    ? equalPrincipalRows
    : fixedEmiSchedule.length > 0
      ? fixedEmiSchedule
      : hasSchedule && outstanding > 0
        ? amortizationSchedule(outstanding, rate, calendarCyclesRemaining, freq, gstPct)
        : [];
  const cyclesRemaining = isEqualPrincipal
    ? equalPrincipalRows.length
    : fixedEmiSchedule.length > 0
      ? fixedEmiSchedule.length
      : calendarCyclesRemaining;
  // An EMI on file above the one the tenure produces (a bank's own figure)
  // clears the loan before its maturity. The instalment count and the lifetime
  // cost then come from that EMI, not from the tenure — else a loan nobody
  // has paid into yet reads "cycle 28 of 114".
  const earlyPayoff =
    hasSchedule && !isEqualPrincipal
      ? earlyPayoffSchedule(principal, rate, emi, tenure, freq, gstPct)
      : null;
  // Equal principal counts the instalments retired off the due date — it has
  // moved one cycle on from the first for each — because the balance can sit
  // above the principal and so says nothing reliable about how many are paid.
  const equalPrincipalPaid =
    isEqualPrincipal && loan.nextDueDate
      ? Math.max(
          0,
          cyclesBetween(
            loan.firstDueDate ?? advanceByCycle(new Date(loan.startedAt), freq, 1),
            loan.nextDueDate,
            freq,
          ),
        )
      : 0;
  const plannedCycles = isEqualPrincipal
    ? equalPrincipalPaid + cyclesRemaining
    : earlyPayoff
      ? earlyPayoff.length
      : tenure;
  const cyclesPaid = isEqualPrincipal
    ? equalPrincipalPaid
    : Math.max(0, plannedCycles - cyclesRemaining);
  // The contract as originally written — what the loan was quoted to cost.
  // An equal-principal loan has no closed-form quote: it is what has been
  // paid plus the instalments still to come.
  const lifetime = !hasSchedule
    ? null
    : isEqualPrincipal
      ? (() => {
          const interest = repaymentEntries.reduce((s, e) => s + Number(e.interestAmount), 0);
          const left = scheduleTotals(outstanding, equalPrincipalRows);
          return {
            totalInterest: Math.round((interest + left.totalInterest) * 100) / 100,
            totalGst: 0,
            totalPayable:
              Math.round((principalSettled + interest + left.totalPayable) * 100) / 100,
          };
        })()
      : earlyPayoff
        ? scheduleTotals(principal, earlyPayoff)
        : loanTotals(principal, rate, tenure, freq, gstPct);
  // Recorded, not projected: what actually left the account as interest. The
  // old figure summed the first N rows of a schedule that assumed every
  // payment landed exactly on its due date for exactly the formula amount.
  const interestPaidEst = interestSettled;
  const interestRemainingEst = fullSchedule.reduce(
    (s, r) => s + r.interest + r.gst,
    0,
  );

  // What you'd owe in interest if you paid today — the same accrual /pay will
  // apply. Mirrors the ad-hoc loans' `interestEstimate` tile.
  const emiAccrual =
    hasSchedule && loan.active && outstanding > 0 && loan.source !== "CARD_EMI"
      ? (() => {
          const anchor = accrualAnchor({
            startedAt: loan.startedAt,
            nextDueDate: loan.nextDueDate,
            frequency: freq,
            entries: repaymentEntries.map((e) => ({
              paidAt: e.paidAt,
              periodTo: e.periodTo,
              interestAmount: Number(e.interestAmount),
            })),
          });
          // Equal principal accrues on actual days over 365, on the balance
          // as it stood each day, as /pay does.
          if (isEqualPrincipal) {
            const accrued = equalPrincipalAccrued({
              outstanding,
              annualRate: rate,
              startedAt: loan.startedAt,
              nextDueDate: loan.nextDueDate,
              frequency: freq,
              entries: equalPrincipalEntries,
              to: new Date(),
            });
            return {
              anchor,
              days: accrued.days,
              cycleDays: 0,
              fraction: 0,
              interest: accrued.interest,
            };
          }
          return {
            anchor,
            ...accrueCycleInterest({
              outstanding,
              annualRate: rate,
              frequency: freq,
              from: anchor,
              to: new Date(),
            }),
          };
        })()
      : null;

  // Projected due dates for the "Upcoming EMIs" preview. Cap at 12 rows; show
  // a "+ N more" hint below.
  //
  // Anchored on the loan's actual `nextDueDate`, not on `startedAt`: the
  // schedule above is re-based on the current outstanding, so its rows number
  // from 1 again and chaining off the start date would label the next payment
  // with a date long past.
  //
  // CREDIT_CARD_LOAN dates follow the linked card's statement+grace cycle
  // (or the loan's own override) instead of a fixed monthly anniversary,
  // so the preview reflects what actually shows up on the card statement.
  const effectiveSd =
    loan.kind === "CREDIT_CARD_LOAN"
      ? loan.loanStatementDate ?? loan.card?.account?.statementDate ?? null
      : null;
  const effectiveGrace =
    loan.kind === "CREDIT_CARD_LOAN"
      ? loan.loanGracePeriod ?? loan.card?.account?.gracePeriod ?? 0
      : 0;
  const useStatementCycle =
    loan.kind === "CREDIT_CARD_LOAN" && effectiveSd != null;
  // Row 1 falls on the loan's next due date; each later row advances one cycle
  // (one statement cycle for a card loan — prev due + 1 day, so the on-or-after
  // lookup lands on the next due rather than returning the same one).
  const scheduleStart = loan.nextDueDate ?? advanceByCycle(loan.startedAt, freq, 1);
  const statementDueByCycle: Date[] = [];
  if (useStatementCycle && fullSchedule.length > 0) {
    const lastCycleNeeded = Math.min(fullSchedule.length, 12);
    let prev: Date | null = null;
    for (let i = 0; i < lastCycleNeeded; i++) {
      const anchor = prev
        ? new Date(prev.getTime() + 24 * 60 * 60 * 1000)
        : new Date(scheduleStart);
      const next = nextStatementDueDate(anchor, effectiveSd!, effectiveGrace);
      statementDueByCycle.push(next);
      prev = next;
    }
  }
  const upcomingPreview = fullSchedule.slice(0, 12).map((r) => ({
    ...r,
    // Keep the loan-wide numbering ("cycle 3 of 12") even though the re-based
    // schedule counts from 1.
    cycle: cyclesPaid + r.cycle,
    dueDate: useStatementCycle
      ? statementDueByCycle[r.cycle - 1] ??
        advanceByCycle(scheduleStart, freq, r.cycle - 1)
      : advanceByCycle(scheduleStart, freq, r.cycle - 1),
  }));
  const moreCycles = Math.max(0, cyclesRemaining - upcomingPreview.length);

  // ── Balance over time (for the area chart) ────────────────────────────
  //
  // Ledger-first: when the loan has recorded entries, walk them NEWEST-first
  // back from the authoritative `outstanding`, adding each principal back as we
  // move into the past. That's exact, and it also handles loans entered
  // mid-life (isExisting), which have no disbursement to walk forward from.
  //
  // Loans predating the ledger fall back to the old forward walk: split each
  // payment at the running balance, or treat the whole amount as principal when
  // there's no rate.
  const balanceSeries: BalancePoint[] = [];
  if (repaymentEntries.length > 0) {
    const points: BalancePoint[] = [];
    let back = outstanding;
    // repaymentEntries is already newest-first.
    for (const e of repaymentEntries) {
      points.push({
        date: e.paidAt.toISOString(),
        label: formatDate(e.paidAt),
        balance: back,
        payment: Number(e.amount),
      });
      back = Math.min(repayBase, back + Number(e.principalAmount));
    }
    balanceSeries.push({
      date: loan.startedAt.toISOString(),
      label: formatDate(loan.startedAt),
      balance: back,
    });
    balanceSeries.push(...points.reverse());
  } else {
    const repayments = payments
      .filter((p) => (isLent ? p.type === "INCOME" : p.type === "EXPENSE"))
      .slice()
      .reverse();
    balanceSeries.push({
      date: loan.startedAt.toISOString(),
      label: formatDate(loan.startedAt),
      balance: principal,
    });
    let runningBalance = principal;
    for (const p of repayments) {
      const amount = Number(p.amount);
      const split =
        rate > 0
          ? splitPayment(runningBalance, rate, amount, freq, gstPct)
          : { principal: Math.min(runningBalance, amount), interest: 0, gst: 0 };
      runningBalance = Math.max(0, runningBalance - split.principal);
      balanceSeries.push({
        date: p.date.toISOString(),
        label: formatDate(p.date),
        balance: runningBalance,
        payment: amount,
      });
    }
  }

  // Grace-window state for the closed-loan banner. Server-component, so
  // `new Date()` is computed once per render on the server.
  const closureGrace =
    !loan.active && loan.foreclosedAt
      ? (() => {
          const ageDays = Math.floor(
            (new Date().getTime() - loan.foreclosedAt.getTime()) / ONE_DAY_MS,
          );
          return {
            ageDays,
            daysLeft: TIMING.loanEmiGraceDays - ageDays,
            inGrace: ageDays <= TIMING.loanEmiGraceDays,
          };
        })()
      : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link href={backPath} className="text-xs text-muted-foreground">
            ← {backLabel}
          </Link>
          <div className="mt-1 flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">
              {counterparty}
            </h1>
            <span
              className={`text-[10px] font-semibold uppercase tracking-widest ${status.tone}`}
            >
              {status.label}
            </span>
          </div>
          <p className="text-xs uppercase tracking-widest text-muted-foreground">
            {loan.kind} · {backLabel}
            {loan.loanAccountNumber ? ` · A/c ${loan.loanAccountNumber}` : ""}
            {!isLent && loan.borrower ? ` · for ${loan.borrower}` : ""}
            {loan.memberContact
              ? ` · ${loan.memberContact.name}${
                  loan.memberContact.relationship
                    ? ` (${loan.memberContact.relationship})`
                    : ""
                }`
              : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* Closed loans are immutable. The only path back to editing is
              reversing the closing EMI within its 3-day grace, which
              re-opens the loan automatically. */}
          {loan.active && (
            <LoanEditButton
              loan={{
                id: loan.id,
                kind: loan.kind,
                source: loan.source,
                direction: loan.direction,
                repaymentMode: loan.repaymentMode,
                principalInstalment:
                  loan.principalInstalment != null ? Number(loan.principalInstalment) : null,
                lender: loan.lender,
                lenderContact: loan.lenderContact,
                borrowerContact: loan.borrowerContact,
                interestCadence: loan.interestCadence,
                memberContactId: loan.memberContactId,
                memberContact: loan.memberContact,
                principal,
                outstanding,
                interestRate:
                  loan.interestRate != null ? Number(loan.interestRate) : null,
                gstOnInterest:
                  loan.gstOnInterest != null
                    ? Number(loan.gstOnInterest)
                    : null,
                emiAmount:
                  loan.emiAmount != null ? Number(loan.emiAmount) : null,
                tenure: loan.tenure,
                frequency: (loan.frequency ?? "MONTHLY") as LoanFrequency,
                charges: loan.charges != null ? Number(loan.charges) : null,
                chargeBreakdown: chargeBreakdown.map((c) => ({
                  label: c.label,
                  amount: Number(c.amount) || 0,
                })),
                accountId: loan.accountId,
                cardId: loan.cardId,
                loanAccountNumber: loan.loanAccountNumber,
                loanStatementDate: loan.loanStatementDate,
                loanGracePeriod: loan.loanGracePeriod,
                isExisting: loan.isExisting,
                startedAt: loan.startedAt.toISOString(),
                firstDueDate: loan.firstDueDate?.toISOString() ?? null,
                notes: loan.notes,
                goldItems: loan.goldItems.map((g) => ({
                  name: g.name,
                  quantity: g.quantity,
                  weightGrams: Number(g.weightGrams),
                  purity: g.purity,
                  notes: g.notes,
                })),
              }}
            />
          )}
          {/* An ad-hoc loan settles through /settle: there is no EMI to split,
              and on a lent loan the money moves the other way. Note the button
              stays available at outstanding 0 — interest can still be owed. */}
          {loan.active && isAdHoc && (
            <LoanSettleButton
              loan={{
                id: loan.id,
                counterparty,
                source: loan.source,
                direction: loan.direction,
                outstanding,
                principal,
                interestRate:
                  loan.interestRate != null ? Number(loan.interestRate) : null,
                interestCadence: loan.interestCadence,
                startedAt: loan.startedAt.toISOString(),
              }}
            />
          )}
          {loan.active && !isAdHoc && outstanding > 0 && (
            <LoanPayButton
              loan={{
                id: loan.id,
                lender: counterparty,
                outstanding,
                emiAmount: loan.emiAmount != null ? Number(loan.emiAmount) : null,
                interestRate:
                  loan.interestRate != null ? Number(loan.interestRate) : null,
                gstOnInterest:
                  loan.gstOnInterest != null ? Number(loan.gstOnInterest) : null,
                frequency: (loan.frequency ?? "MONTHLY") as LoanFrequency,
              }}
            />
          )}
          {loan.active && isLent && outstanding > 0 && (
            <LoanWriteOffButton loanId={loan.id} outstanding={outstanding} />
          )}
        </div>
      </div>

      {closureGrace && (
        <div
          className={`rounded-lg border p-3 text-sm ${
            closureGrace.inGrace
              ? "border-amber-500/40 bg-amber-500/5 text-amber-900 dark:text-amber-200"
              : "border-border bg-muted/40 text-muted-foreground"
          }`}
        >
          {closureGrace.inGrace ? (
            <>
              <strong className="font-semibold">
                Loan closed{" "}
                {closureGrace.ageDays === 0
                  ? "today"
                  : `${closureGrace.ageDays}d ago`}
                .
              </strong>{" "}
              You have{" "}
              {closureGrace.daysLeft === 0
                ? "until end of day"
                : `${closureGrace.daysLeft} day${closureGrace.daysLeft === 1 ? "" : "s"}`}{" "}
              to edit or delete the closing EMI from the{" "}
              <Link href="/transactions" className="underline">
                transactions list
              </Link>{" "}
              if it was wrong. After that the loan and its history are
              permanent.
            </>
          ) : (
            <>
              <strong className="font-semibold">Loan closed and locked.</strong>{" "}
              The {TIMING.loanEmiGraceDays}-day grace window for the closing EMI
              ended {closureGrace.ageDays - TIMING.loanEmiGraceDays}d ago.
              Changes now require an Owner/Admin override.
            </>
          )}
        </div>
      )}

      <section className="rounded-2xl border bg-linear-to-br from-card to-muted/40 p-5 sm:p-6">
        <div className="grid gap-6 md:grid-cols-[1.4fr_1fr]">
          <div className="flex flex-col justify-between gap-4">
            <div>
              <div className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
                {isLent ? "Receivable" : "Outstanding"}
              </div>
              <div
                className={`mt-1 text-4xl font-bold tabular-nums ${
                  outstanding > 0 ? "text-foreground" : "text-emerald-700 dark:text-emerald-400"
                }`}
              >
                {formatINR(outstanding)}
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {isLent
                  ? `${formatINR(paid)} recovered of ${formatINR(principal)} lent to ${counterparty}`
                  : `${formatINR(paid)} paid of ${formatINR(repayBase)}`}
              </div>
              {hasSchedule && (
                <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                  Cycle {Math.min(plannedCycles, cyclesPaid + 1)} of {plannedCycles}
                  {cyclesRemaining > 0 ? ` · ${cyclesRemaining} left` : ""}
                </div>
              )}
              {isEqualPrincipal && hasSchedule && principalSlice > 0 && (
                <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                  {formatINR(principalSlice)} of principal every instalment, plus
                  the interest for the days
                </div>
              )}
              {earlyPayoff && (
                <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                  {formatINR(emi)} clears it in {plannedCycles} EMIs, ahead of
                  the {tenure} of its tenure
                </div>
              )}
            </div>
            <div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
              </div>
              <div className="mt-1.5 text-[11px] text-muted-foreground tabular-nums">
                {pct.toFixed(1)}% {isLent ? "recovered" : "repaid"}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 sm:gap-4 md:grid-cols-1 md:grid-rows-3">
            {isAdHoc ? (
              <SubStat
                label="Interest settled"
                value={formatInterestCadence(loan.interestCadence)}
              />
            ) : (
              <SubStat
                label={
                  isEqualPrincipal
                    ? "Next instalment"
                    : loan.emiAmount != null
                      ? `${FREQUENCY_LABEL[freqKey]} EMI`
                      : "EMI"
                }
                value={loan.emiAmount != null ? formatINR(Number(loan.emiAmount)) : "—"}
              />
            )}
            <SubStat
              label="Interest rate"
              value={
                loan.interestRate != null ? `${Number(loan.interestRate)}% p.a.` : "—"
              }
            />
            <SubStat
              label={isAdHoc ? "Next settlement" : "Next due"}
              value={
                loan.nextDueDate
                  ? formatDate(loan.nextDueDate)
                  : loan.interestCadence === "AT_MATURITY"
                    ? "At maturity"
                    : "—"
              }
            />
          </div>
        </div>
      </section>

      {/* Ad-hoc loans have no lifetime schedule, so the tiles report what was
          actually recorded plus one clearly-labelled estimate. */}
      {isAdHoc && (
        <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <KpiTile
            label={isLent ? "Interest received" : "Interest paid"}
            value={formatINR(interestSettled)}
            hint={
              repaymentEntries.length > 0
                ? `over ${repaymentEntries.length} settlement${repaymentEntries.length === 1 ? "" : "s"}`
                : "Nothing recorded yet"
            }
            tone={isLent ? "gain" : "loss"}
          />
          <KpiTile
            label="Interest accrued"
            value={
              interestEstimate ? formatINR(interestEstimate.expected) : "—"
            }
            hint={
              interestEstimate
                ? `estimate since ${formatDate(interestEstimate.anchor)}`
                : "No interest on this loan"
            }
          />
          <KpiTile
            label={isLent ? "Principal recovered" : "Principal repaid"}
            value={formatINR(paid)}
            hint={
              principalSettled > 0 && Math.abs(principalSettled - paid) > 1
                ? `${formatINR(principalSettled)} recorded`
                : `of ${formatINR(principal)}`
            }
            tone="gain"
          />
          <KpiTile
            label={isAdHoc && loan.interestCadence === "AT_MATURITY" ? "Matures" : "Next settlement"}
            value={
              loan.nextDueDate
                ? formatDate(loan.nextDueDate)
                : loan.maturityAt
                  ? formatDate(loan.maturityAt)
                  : "—"
            }
            hint={formatInterestCadence(loan.interestCadence)}
          />
        </section>
      )}

      {lifetime && (
        <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <KpiTile
            label="Total payable"
            value={formatINR(lifetime.totalPayable)}
            hint="Principal + interest"
          />
          <KpiTile
            label="Lifetime interest"
            value={formatINR(lifetime.totalInterest + lifetime.totalGst)}
            hint={
              lifetime.totalGst > 0
                ? `incl. ₹${Math.round(lifetime.totalGst)} GST`
                : isEqualPrincipal
                  ? "Paid so far and what is left"
                  : earlyPayoff
                    ? `At the ${formatINR(emi)} EMI on file`
                    : "As originally scheduled"
            }
            tone="loss"
          />
          <KpiTile
            label="Interest paid"
            value={formatINR(interestPaidEst)}
            hint={
              repaymentEntries.length > 0
                ? `${repaymentEntries.length} payment${repaymentEntries.length === 1 ? "" : "s"} recorded`
                : "No payments yet"
            }
            tone="loss"
          />
          <KpiTile
            label="Interest left"
            value={formatINR(interestRemainingEst)}
            hint={
              cyclesRemaining > 0
                ? `${cyclesRemaining} ${isEqualPrincipal ? "instalment" : "EMI"}${cyclesRemaining === 1 ? "" : "s"} left`
                : "Loan complete"
            }
            tone={cyclesRemaining > 0 ? "muted" : "gain"}
          />
        </section>
      )}

      {/* What paying today would cost in interest — the same accrual /pay
          applies, so the dialog can't surprise the user with a bigger number. */}
      {emiAccrual && emiAccrual.interest > 0 && (
        <section className="rounded-lg border bg-card px-5 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">Interest accrued so far</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {Math.round(emiAccrual.days)} day
                {Math.round(emiAccrual.days) === 1 ? "" : "s"} since{" "}
                {formatDate(emiAccrual.anchor)} · {rate}% p.a. on{" "}
                {formatINR(outstanding)}
              </p>
            </div>
            <span className="text-lg font-semibold tabular-nums">
              {formatINR(emiAccrual.interest)}
            </span>
          </div>
        </section>
      )}

      {lifetime &&
        loan.active &&
        outstanding > 0 &&
        interestRemainingEst > 0 && (
          <section className="rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-4 dark:border-emerald-400/30">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-emerald-800 dark:text-emerald-300">
                  Foreclose now
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Pay off the {formatINR(outstanding)} outstanding today and
                  skip the remaining {cyclesRemaining}{" "}
                  {isEqualPrincipal ? "instalment" : "EMI"}
                  {cyclesRemaining === 1 ? "" : "s"}.
                </p>
              </div>
              <div className="text-right">
                <div className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
                  You save
                </div>
                <div className="text-2xl font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
                  {formatINR(interestRemainingEst)}
                </div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  in interest
                  {gstPct ? " + GST" : ""}
                </div>
              </div>
            </div>
          </section>
        )}

      {balanceSeries.length >= 2 && (
        <section className="rounded-lg border bg-card p-5">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold">Balance over time</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Outstanding after each repayment
                {rate > 0 ? " (principal split estimated)" : ""}
              </p>
            </div>
            <div className="text-right text-xs text-muted-foreground tabular-nums">
              {formatINR(paid)} of {formatINR(repayBase)} repaid
            </div>
          </div>
          <div className="mt-3 min-w-0">
            <LoanBalanceChart data={balanceSeries} />
          </div>
        </section>
      )}

      <section className="rounded-lg border bg-card p-5">
        <h2 className="text-sm font-semibold">Loan terms</h2>
        <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
          <Row label="Principal" value={formatINR(principal)} />
          <Row
            label={isAdHoc ? "Term" : "Tenure"}
            value={
              loan.tenure != null
                ? isAdHoc
                  ? `${loan.tenure} months`
                  : `${loan.tenure} ${FREQUENCY_UNIT[freqKey]}`
                : "—"
            }
          />
          <Row
            label={isAdHoc ? "Interest settled" : "Cadence"}
            value={
              isAdHoc
                ? formatInterestCadence(loan.interestCadence)
                : FREQUENCY_LABEL[freqKey]
            }
          />
          {!isAdHoc && loan.gstOnInterest != null && (
            <Row
              label="GST on interest"
              value={`${Number(loan.gstOnInterest)}%`}
            />
          )}
          {isEqualPrincipal && (
            <Row label="Repayment" value="Equal principal" />
          )}
          {isEqualPrincipal && principalSlice > 0 && (
            <Row label="Principal per instalment" value={formatINR(principalSlice)} />
          )}
          {/* The balance was raised above the principal: interest the lender
              added before the instalments began. */}
          {isEqualPrincipal && repayBase - principal > 0.5 && (
            <Row
              label="Interest added to the loan"
              value={formatINR(repayBase - principal)}
            />
          )}
          <Row label="Started on" value={formatDate(loan.startedAt)} />
          {loan.firstDueDate && (
            <Row label="First EMI on" value={formatDate(loan.firstDueDate)} />
          )}
          {loan.maturityAt && (
            <Row label="Matures on" value={formatDate(loan.maturityAt)} />
          )}
          {loan.foreclosedAt && (
            <Row label="Closed on" value={formatDate(loan.foreclosedAt)} />
          )}
          {loan.account && (
            <Row
              label={
                isLent
                  ? "Paid from"
                  : loan.source === "BANK"
                    ? "Disbursed into"
                    : "Linked account"
              }
              value={
                <Link
                  href={`/accounts/${loan.account.id}`}
                  className="underline-offset-2 hover:underline"
                >
                  {loan.account.name}
                </Link>
              }
            />
          )}
          {loan.card && (
            <Row
              label="Credit card"
              value={
                <Link
                  href={`/cards/${loan.card.id}`}
                  className="underline-offset-2 hover:underline"
                >
                  {loan.card.name}
                </Link>
              }
            />
          )}
          {loan.loanAccountNumber && (
            <Row
              label="Loan account no."
              value={
                <span className="font-mono text-xs">
                  {loan.loanAccountNumber}
                </span>
              }
            />
          )}
          {(loan.loanStatementDate != null || loan.loanGracePeriod != null) && (
            <Row
              label="Billing cycle override"
              value={
                <span className="text-xs">
                  {loan.loanStatementDate != null
                    ? `statement on ${loan.loanStatementDate}`
                    : "card default statement"}
                  {loan.loanGracePeriod != null
                    ? ` · ${loan.loanGracePeriod}-day grace`
                    : ""}
                </span>
              }
            />
          )}
          {loan.charges != null && Number(loan.charges) > 0 && (
            <Row label="Upfront charges" value={formatINR(Number(loan.charges))} />
          )}
        </dl>
        {loan.notes && (
          <p className="mt-4 whitespace-pre-wrap rounded-md bg-muted/40 p-3 text-sm">
            {loan.notes}
          </p>
        )}
      </section>

      {chargeBreakdown.length > 0 && (
        <section className="rounded-lg border bg-card p-5">
          <h2 className="text-sm font-semibold">Charge breakdown</h2>
          <table className="mt-3 w-full text-sm">
            <tbody>
              {chargeBreakdown.map((c, i) => (
                <tr key={i} className="border-b last:border-0">
                  <td className="py-1.5">{c.label}</td>
                  <td className="py-1.5 text-right tabular-nums">
                    {formatINR(Number(c.amount) || 0)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {loan.kind === "GOLD" && loan.goldItems.length > 0 && (
        <section className="rounded-lg border bg-card p-5">
          <h2 className="text-sm font-semibold">Pledged gold items</h2>
          <table className="mt-3 w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wider text-muted-foreground border-b">
                <th className="py-2">Name</th>
                <th className="py-2 text-right">Qty</th>
                <th className="py-2 text-right">Weight (g)</th>
                <th className="py-2 text-right">Purity</th>
              </tr>
            </thead>
            <tbody>
              {loan.goldItems.map((g) => (
                <tr key={g.id} className="border-b last:border-0">
                  <td className="py-2">{g.name}</td>
                  <td className="py-2 text-right tabular-nums">{g.quantity}</td>
                  <td className="py-2 text-right tabular-nums">
                    {Number(g.weightGrams).toFixed(3)}
                  </td>
                  <td className="py-2 text-right tabular-nums">
                    {g.purity != null ? `${g.purity}K` : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {upcomingPreview.length > 0 && (
        <section className="rounded-lg border bg-card">
          <header className="px-5 py-3 border-b">
            <h2 className="text-sm font-semibold">
              {isEqualPrincipal ? "Upcoming instalments" : "Upcoming EMIs"}
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {isEqualPrincipal
                ? `${formatINR(outstanding)} outstanding, repaid ${formatINR(principalSlice)} at a time plus the interest for each cycle's days — ${cyclesRemaining} payment${cyclesRemaining === 1 ? "" : "s"} left${
                    equalPrincipalRows.length > 0
                      ? `, the last on ${formatDate(equalPrincipalRows[equalPrincipalRows.length - 1].dueDate)}`
                      : ""
                  }`
                : fixedEmiSchedule.length > 0
                ? `${formatINR(outstanding)} outstanding at the current ${formatINR(emi)} EMI — ${cyclesRemaining} payment${cyclesRemaining === 1 ? "" : "s"} left`
                : `Reducing-balance schedule re-amortized from ${formatINR(outstanding)} over the ${cyclesRemaining} cycle${cyclesRemaining === 1 ? "" : "s"} to maturity`}
            </p>
          </header>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wider text-muted-foreground border-b bg-muted/30">
                  <th className="px-5 py-2">Cycle</th>
                  <th className="px-5 py-2">Due</th>
                  <th className="px-5 py-2 text-right">Opening</th>
                  <th className="px-5 py-2 text-right">Principal</th>
                  <th className="px-5 py-2 text-right">Interest</th>
                  {gstPct ? <th className="px-5 py-2 text-right">GST</th> : null}
                  <th className="px-5 py-2 text-right">
                    {isEqualPrincipal ? "Instalment" : "EMI"}
                  </th>
                  <th className="px-5 py-2 text-right">Closing</th>
                </tr>
              </thead>
              <tbody>
                {upcomingPreview.map((r) => (
                  <tr key={r.cycle} className="border-b last:border-0 hover:bg-muted/20">
                    <td className="px-5 py-2 tabular-nums">{r.cycle}</td>
                    <td className="px-5 py-2 text-muted-foreground whitespace-nowrap tabular-nums">
                      {formatDate(r.dueDate)}
                    </td>
                    <td className="px-5 py-2 text-right tabular-nums">
                      {formatINR(r.opening)}
                    </td>
                    <td className="px-5 py-2 text-right tabular-nums">
                      {formatINR(r.principal)}
                    </td>
                    <td className="px-5 py-2 text-right tabular-nums text-muted-foreground">
                      {formatINR(r.interest)}
                    </td>
                    {gstPct ? (
                      <td className="px-5 py-2 text-right tabular-nums text-muted-foreground">
                        {formatINR(r.gst)}
                      </td>
                    ) : null}
                    <td className="px-5 py-2 text-right tabular-nums font-medium">
                      {formatINR(r.totalPaid)}
                    </td>
                    <td className="px-5 py-2 text-right tabular-nums">
                      {formatINR(r.closing)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {moreCycles > 0 && (
            <p className="border-t px-5 py-2 text-center text-[11px] text-muted-foreground">
              + {moreCycles} more {isEqualPrincipal ? "instalment" : "EMI"}
              {moreCycles === 1 ? "" : "s"} until the
              balance clears
            </p>
          )}
        </section>
      )}

      {/* Replaces the "Upcoming EMIs" table for ad-hoc loans: what actually
          happened, rather than a projection of what should. */}
      {isAdHoc && ledger.length > 0 && (
        <section className="rounded-lg border bg-card">
          <div className="px-5 pt-5">
            <h2 className="text-sm font-semibold">
              Interest &amp; repayment ledger
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Every amount that changed hands, as recorded on the day.
            </p>
          </div>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-y bg-muted/40 text-[11px] uppercase tracking-widest text-muted-foreground">
                <tr>
                  <th className="px-5 py-2 text-left font-medium">Date</th>
                  <th className="px-3 py-2 text-left font-medium">Covers</th>
                  <th className="px-3 py-2 text-right font-medium">Interest</th>
                  <th className="px-3 py-2 text-right font-medium">Principal</th>
                  <th className="px-5 py-2 text-left font-medium">Notes</th>
                </tr>
              </thead>
              <tbody>
                {ledger.map((e) => (
                  <tr key={e.id} className="border-b last:border-0">
                    <td className="px-5 py-2 tabular-nums">
                      {formatDate(e.paidAt)}
                      {e.transactionId == null && e.kind !== "WRITE_OFF" && (
                        <span className="ml-1.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                          cash
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-xs text-muted-foreground tabular-nums">
                      {e.kind === "WRITE_OFF"
                        ? "written off"
                        : e.kind === "DISBURSEMENT"
                          ? isLent
                            ? "given"
                            : "received"
                          : e.periodFrom || e.periodTo
                            ? `${e.periodFrom ? formatDate(e.periodFrom) : "?"} → ${
                                e.periodTo ? formatDate(e.periodTo) : "?"
                              }`
                            : "—"}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {Number(e.interestAmount) > 0
                        ? formatINR(Number(e.interestAmount))
                        : "—"}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {Number(e.principalAmount) > 0
                        ? formatINR(Number(e.principalAmount))
                        : "—"}
                    </td>
                    <td className="px-5 py-2 text-xs text-muted-foreground">
                      {e.notes ?? "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t bg-muted/40 text-xs font-medium">
                  <td className="px-5 py-2" colSpan={2}>
                    Recorded total
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {formatINR(interestSettled)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {formatINR(principalSettled)}
                  </td>
                  <td className="px-5 py-2" />
                </tr>
              </tfoot>
            </table>
          </div>
        </section>
      )}

      <Tabs defaultValue="history" className="space-y-4">
        <TabsList>
          <TabsTrigger value="history">
            {isLent ? "Cash history" : "Payment history"}
          </TabsTrigger>
          <TabsTrigger value="documents">Documents</TabsTrigger>
        </TabsList>
        <TabsContent value="history">
          <LoanPaymentHistory
            payments={payments.map<LoanPaymentRow>((p) => ({
              id: p.id,
              type: p.type,
              kind: p.kind,
              amount: Number(p.amount),
              date: p.date.toISOString(),
              description: p.description,
              // Null for pre-ledger rows; the component then falls back to the
              // type/kind heuristic, exactly like the API guards do.
              ledgerKind: p.loanLedgerEntry?.kind ?? null,
              paidBy: p.paidByContact?.name ?? null,
            }))}
            totalRepaid={totalRepaid}
            direction={loan.direction}
            adHoc={isAdHoc}
          />
        </TabsContent>
        <TabsContent value="documents">
          <section className="rounded-lg border bg-card p-5">
            <h2 className="text-sm font-semibold">Documents</h2>
            <p className="mb-3 mt-0.5 text-xs text-muted-foreground">
              Sanction letters, agreements, statements, receipts — anything
              about this loan. PDFs and images.
            </p>
            <AttachmentList ownerKind="LOAN_DOCUMENT" ownerId={loan.id} />
          </section>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-dashed border-border/60 py-1.5 last:border-0">
      <dt className="text-xs uppercase tracking-wider text-muted-foreground">{label}</dt>
      <dd className="text-right tabular-nums">{value}</dd>
    </div>
  );
}

function SubStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border bg-background/60 p-3">
      <div className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
        {label}
      </div>
      <div className="mt-1 text-lg font-semibold tabular-nums">{value}</div>
    </div>
  );
}

function KpiTile({
  label,
  value,
  hint,
  tone = "muted",
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: "muted" | "gain" | "loss";
}) {
  const valueClass =
    tone === "gain"
      ? "text-emerald-700 dark:text-emerald-400"
      : tone === "loss"
        ? "text-destructive"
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
