/**
 * Time-aware interest accrual for EMI loans.
 *
 * `loan-math.ts` answers "what does the contract say each cycle costs" — a
 * pure formula with no date input, so `outstanding × annualRate / cyclesPerYear`
 * is charged whether the payment lands a day or a year after the last one. On a
 * YEARLY gold loan that bills a full year of interest on a payment made a month
 * in. This module answers the other question a bank actually asks: "how much
 * interest has accrued between the last settled date and today."
 *
 * Broken-period interest, pro-rated over the cycle:
 *
 *   cycleDays = actual days from `from` to one cycle later
 *   fraction  = elapsedDays / cycleDays            (uncapped)
 *   interest  = outstanding · periodicRate · fraction
 *
 * Pro-rating the *cycle* rate rather than accruing raw actual/365 is what keeps
 * this backward compatible: an EMI paid on its due date has elapsed == cycleDays,
 * so `fraction` is exactly 1 and the split reproduces `splitPayment` to the
 * rupee. Only off-schedule payments move. For YEARLY frequency the two forms are
 * algebraically identical (periodicRate == annualRate/100, cycleDays == 365).
 *
 * `fraction` is deliberately uncapped: a payment made two cycles after the last
 * one owes two cycles of interest. Penal interest is a separate charge and is
 * not modelled here.
 *
 * Unlike `hand-loan-interest.ts` — whose header notes that nothing it returns is
 * ever persisted — the numbers here ARE persisted, as the principal/interest
 * split on a LoanLedgerEntry. Kept out of `loan-math.ts` so that module stays
 * free of ledger and date-resolution concerns.
 */

import {
  advanceByCycle,
  calculateEMI,
  dailyBalanceInterest,
  dayCount,
  monthsPerCycle,
  periodicRate,
  type LoanFrequency,
} from "@/lib/loan-math";

const round2 = (n: number) => Math.round(n * 100) / 100;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days between two dates, floored at 0. */
function daysBetween(from: Date, to: Date): number {
  return Math.max(0, (to.getTime() - from.getTime()) / DAY_MS);
}

export type AccrualLedgerEntry = {
  paidAt: Date;
  periodTo: Date | null;
  interestAmount: number;
};

/**
 * The date interest is settled up to — the `from` edge of the next accrual.
 *
 * 1. Latest entry that actually settled interest → its `periodTo` (what the
 *    user said the money covered) else its `paidAt`. Only interest-bearing
 *    entries move the mark; a pure principal prepayment settles no period.
 * 2. No such entry, but the loan has a `nextDueDate` → the start of the cycle
 *    that due date closes.
 * 3. Otherwise the loan's start.
 *
 * Rule 2 carries the load for existing data. A loan entered mid-life
 * (`isExisting`) has a `startedAt` years in the past and no ledger history, so
 * falling straight to rule 3 would accrue years of interest onto its first
 * payment. Anchoring at the current cycle's start is right for fresh and
 * mid-life loans alike. Payments recorded before the ledger existed still land
 * on rule 1 through the `paidAt` fallback, so no backfill is needed.
 */
export function accrualAnchor(args: {
  startedAt: Date;
  nextDueDate: Date | null;
  frequency: LoanFrequency;
  entries: AccrualLedgerEntry[];
}): Date {
  const settled = args.entries
    .filter((e) => e.interestAmount > 0)
    .sort((a, b) => b.paidAt.getTime() - a.paidAt.getTime())[0];
  if (settled) return settled.periodTo ?? settled.paidAt;

  if (args.nextDueDate) {
    const cycleStart = advanceByCycle(new Date(args.nextDueDate), args.frequency, -1);
    // Never earlier than the loan itself — a nextDueDate less than one cycle
    // after startedAt (hand-entered, or a statement-cycle first due) would
    // otherwise accrue interest for days before the money was borrowed.
    return cycleStart < args.startedAt ? args.startedAt : cycleStart;
  }
  return args.startedAt;
}

export type Accrual = {
  days: number;
  cycleDays: number;
  fraction: number;
  interest: number;
};

/**
 * Interest accrued on `outstanding` between `from` and `to`, pro-rated over the
 * cycle. `cycleDays` is measured from `from` rather than assumed, so February
 * and a 31-day month each get their own denominator.
 */
export function accrueCycleInterest(args: {
  outstanding: number;
  annualRate: number;
  frequency: LoanFrequency;
  from: Date;
  to: Date;
}): Accrual {
  const cycleDays = daysBetween(
    args.from,
    advanceByCycle(new Date(args.from), args.frequency, 1),
  );
  const days = daysBetween(args.from, args.to);
  // A degenerate cycleDays (identical dates) would divide by zero; treat the
  // period as fully elapsed, which is what the old formula-only split assumed.
  const fraction = cycleDays > 0 ? days / cycleDays : 1;
  const rate = periodicRate(args.annualRate ?? 0, args.frequency);
  const interest =
    args.outstanding > 0 && rate > 0
      ? round2(args.outstanding * rate * fraction)
      : 0;
  return { days, cycleDays, fraction, interest };
}

export type BankStyleSplit = Accrual & {
  interest: number;
  gst: number;
  principal: number;
  /** Interest left unpaid because the payment didn't cover the accrual. */
  shortfall: number;
  /** Paid over and above outstanding + interest + GST. */
  excess: number;
};

/**
 * Apply a payment the way a bank does: accrued interest first, GST on that
 * interest, whatever remains reduces principal.
 *
 * Underpaying leaves `principal` at 0 and reports the `shortfall` — the balance
 * does not fall, and the unpaid interest stays owed. Overpaying clamps
 * `principal` at `outstanding` and reports the `excess` so the caller can reject
 * it rather than silently absorb money the loan can't account for.
 */
export function applyPaymentBankStyle(args: {
  amount: number;
  outstanding: number;
  annualRate: number;
  frequency: LoanFrequency;
  gstOnInterestPct: number | null;
  from: Date;
  to: Date;
}): BankStyleSplit {
  const accrual = accrueCycleInterest({
    outstanding: args.outstanding,
    annualRate: args.annualRate,
    frequency: args.frequency,
    from: args.from,
    to: args.to,
  });
  const interest = accrual.interest;
  const gst =
    args.gstOnInterestPct && args.gstOnInterestPct > 0
      ? round2(interest * (args.gstOnInterestPct / 100))
      : 0;

  const towardsPrincipal = args.amount - interest - gst;
  const shortfall = towardsPrincipal < 0 ? round2(-towardsPrincipal) : 0;
  const principal = round2(
    Math.min(args.outstanding, Math.max(0, towardsPrincipal)),
  );
  const excess = round2(Math.max(0, towardsPrincipal - args.outstanding));

  return { ...accrual, interest, gst, principal, shortfall, excess };
}

/**
 * Payment cycles left between `asOf` and maturity, floored at 1 — a loan still
 * carrying a balance always has at least one payment to go.
 *
 * Derived from the calendar rather than by counting payments so it survives
 * prepayments, skipped cycles, and loans entered mid-life. Since a
 * part-prepayment keeps the tenure and recomputes the EMI, maturity is the
 * fixed point and this is the honest denominator.
 */
export function remainingCycles(
  asOf: Date,
  maturityAt: Date,
  frequency: LoanFrequency,
): number {
  const months =
    (maturityAt.getFullYear() - asOf.getFullYear()) * 12 +
    (maturityAt.getMonth() - asOf.getMonth()) +
    // Fractional month from the day-of-month offset, so a maturity 20 days out
    // rounds toward 1 cycle rather than 0.
    (maturityAt.getDate() - asOf.getDate()) / 30;
  return Math.max(1, Math.round(months / monthsPerCycle(frequency)));
}

/**
 * Whether a payment prepays principal — pays materially more than the
 * instalment(s) the elapsed cycles cover. Only such a payment may re-amortize
 * the EMI. A scheduled on-time payment must leave the instalment untouched:
 * real loans rarely sit exactly on the formula's curve (bank-quoted EMIs are
 * rounded, `isExisting` loans carry a hand-entered outstanding, and maturityAt
 * need not land on the due-date grid), so an unconditional recompute after
 * every payment made the EMI drift — paying one ordinary 18,211 EMI rewrote
 * the next one to a different number.
 *
 * `cyclesCovered` is the elapsed cycles the payment settles (the accrual's
 * `fraction`), so a two-cycle catch-up of 2×EMI is not mistaken for a
 * prepayment. A null/zero `emiAmount` counts as prepaying so the first payment
 * on a loan with no instalment on file can put one there. 1% tolerance absorbs
 * rupee rounding on a hand-entered EMI.
 */
export function isEmiPrepayment(args: {
  amount: number;
  emiAmount: number | null;
  cyclesCovered?: number;
}): boolean {
  if (args.emiAmount == null || args.emiAmount <= 0) return true;
  const cycles = Math.max(1, Math.round(args.cyclesCovered ?? 1));
  return args.amount > args.emiAmount * cycles * 1.01;
}

/**
 * Whether a payment retires the instalment scheduled for `nextDueDate` — the
 * test /pay uses to decide if the due date rolls one cycle on.
 *
 * Cash: at least a full instalment (1% tolerance for a rounded EMI). Time: the
 * payment lands in the second half of the cycle that `nextDueDate` closes, or
 * any time after it. A full instalment's worth of cash early in the cycle,
 * right after the previous due date, is a prepayment and leaves the schedule
 * alone; a late payment still retires the instalment it was for.
 *
 * Measured against the SCHEDULE, never the accrual anchor. The anchor is the
 * previous payment's date, so one instalment recorded a day late (paid on the
 * 3rd, due on the 2nd) dragged it forward, and the next instalment paid on its
 * own due date then spanned only 30 of 31 days — short of the old `fraction
 * >= 0.99` test. The due date never rolled, the loan sat in the dashboard's
 * Overdue group fully paid, and every later payment landed one cycle behind
 * for good.
 */
export function retiresScheduledInstalment(args: {
  amount: number;
  emiAmount: number;
  nextDueDate: Date;
  frequency: LoanFrequency;
  paidAt: Date;
}): boolean {
  if (args.amount < args.emiAmount * 0.99) return false;
  const cycleStart = advanceByCycle(new Date(args.nextDueDate), args.frequency, -1);
  const cycleMs = args.nextDueDate.getTime() - cycleStart.getTime();
  if (cycleMs <= 0) return true;
  const elapsed = (args.paidAt.getTime() - cycleStart.getTime()) / cycleMs;
  return elapsed >= 0.5;
}

/**
 * The EMI that clears `outstanding` by maturity with the tenure unchanged.
 * Returns null when the loan has no schedule to re-amortize (no rate, no
 * maturity, nothing left owing), so callers can leave `emiAmount` untouched.
 */
export function recalculatedEmi(args: {
  outstanding: number;
  annualRate: number;
  frequency: LoanFrequency;
  maturityAt: Date | null;
  asOf: Date;
}): number | null {
  if (args.outstanding <= 0) return null;
  if (!args.maturityAt) return null;
  if (!args.annualRate || args.annualRate <= 0) return null;
  const cycles = remainingCycles(args.asOf, args.maturityAt, args.frequency);
  const emi = calculateEMI(args.outstanding, args.annualRate, cycles, args.frequency);
  return emi > 0 ? emi : null;
}

/**
 * Whether an amount is the instalment on file, give or take 1% — a bank's
 * rounding or day count, not a prepayment and not a part-payment.
 */
export function isInstalmentAmount(amount: number, instalment: number | null): boolean {
  return (
    instalment != null &&
    instalment > 0 &&
    amount >= instalment * 0.99 &&
    amount <= instalment * 1.01
  );
}

/** A repayment as the equal-principal accrual needs it: what it settled, and how much principal. */
export type EqualPrincipalEntry = AccrualLedgerEntry & { principalAmount: number };

/**
 * Interest an EQUAL_PRINCIPAL loan has accrued and not yet settled, up to `to`.
 *
 * Runs from the accrual anchor (the date interest is settled to) on actual
 * days over 365. A payment that went wholly to principal since then — an
 * extra payment — settled no interest and so did not move the anchor; it is a
 * step in the balance instead, and each side of it is charged on the balance
 * as it stood.
 */
export function equalPrincipalAccrued(args: {
  outstanding: number;
  annualRate: number;
  startedAt: Date;
  nextDueDate: Date | null;
  frequency: LoanFrequency;
  entries: EqualPrincipalEntry[];
  to: Date;
}): { anchor: Date; days: number; interest: number } {
  const anchor = accrualAnchor({
    startedAt: args.startedAt,
    nextDueDate: args.nextDueDate,
    frequency: args.frequency,
    entries: args.entries,
  });
  return {
    anchor,
    days: dayCount(anchor, args.to),
    interest: dailyBalanceInterest({
      outstanding: args.outstanding,
      annualRate: args.annualRate,
      from: anchor,
      to: args.to,
      payments: args.entries
        .filter((e) => e.interestAmount <= 0 && e.principalAmount > 0)
        .map((e) => ({ paidAt: e.paidAt, principal: e.principalAmount })),
    }),
  };
}

/**
 * The instalment an EQUAL_PRINCIPAL loan owes on `nextDueDate`: one slice of
 * principal (the whole balance on the last one) plus the interest unsettled by
 * then. This is what goes on file as the loan's `emiAmount`.
 */
export function equalPrincipalDue(args: {
  outstanding: number;
  annualRate: number;
  principalInstalment: number;
  startedAt: Date;
  nextDueDate: Date;
  frequency: LoanFrequency;
  entries: EqualPrincipalEntry[];
}): { principal: number; interest: number; total: number } {
  if (!(args.outstanding > 0) || !(args.principalInstalment > 0)) {
    return { principal: 0, interest: 0, total: 0 };
  }
  const principal = round2(Math.min(args.outstanding, args.principalInstalment));
  const { interest } = equalPrincipalAccrued({ ...args, to: args.nextDueDate });
  return { principal, interest, total: round2(principal + interest) };
}

export type EqualPrincipalSplit = {
  /** The payment is the instalment due on `nextDueDate`. */
  scheduled: boolean;
  interest: number;
  principal: number;
  /** Days of interest the split covers. */
  days: number;
  /** Accrued interest the payment did not cover. */
  shortfall: number;
  /** Paid over and above the balance and its interest. */
  excess: number;
};

/**
 * Split a payment on an EQUAL_PRINCIPAL loan.
 *
 * The contract fixes the principal in an instalment, not the instalment. So
 * when the payment is the instalment that is due — the amount on file within
 * 1%, landing in the back half of its cycle or later (the same test that rolls
 * the due date) — the slice goes to principal and whatever else was paid is
 * interest. The balance then follows the lender's schedule to the rupee
 * however its day count or rounding differs from ours, and whichever day the
 * debit actually lands on.
 *
 * An extra payment — one the user marked as on top of the schedule — goes
 * wholly to principal, as a lender credits it: no interest is settled, and the
 * instalment that follows carries the interest for the days before it at the
 * higher balance (see `equalPrincipalAccrued`). One that would clear the whole
 * balance is a payoff, not an extra, and settles its interest like any other.
 *
 * Anything else — a part-payment, an off-schedule amount — is applied like any
 * other loan payment: the interest accrued and unsettled (`accrued`) first,
 * the rest to principal.
 */
export function splitEqualPrincipalPayment(args: {
  amount: number;
  outstanding: number;
  principalInstalment: number;
  /** The instalment on file for `nextDueDate`: slice + the interest due then. */
  instalment: number | null;
  nextDueDate: Date | null;
  frequency: LoanFrequency;
  paidAt: Date;
  /** Marked by the user as a payment on top of the schedule. */
  extra: boolean;
  /** Interest accrued and unsettled up to `paidAt`, and the days it spans. */
  accrued: number;
  days: number;
}): EqualPrincipalSplit {
  if (args.extra && args.amount < args.outstanding) {
    return {
      scheduled: false,
      interest: 0,
      principal: round2(args.amount),
      days: 0,
      shortfall: 0,
      excess: 0,
    };
  }
  const slice = round2(Math.min(args.outstanding, args.principalInstalment));
  const scheduled =
    args.nextDueDate != null &&
    slice > 0 &&
    args.amount >= slice &&
    isInstalmentAmount(args.amount, args.instalment) &&
    retiresScheduledInstalment({
      amount: args.amount,
      emiAmount: args.instalment ?? args.amount,
      nextDueDate: args.nextDueDate,
      frequency: args.frequency,
      paidAt: args.paidAt,
    });
  if (scheduled && args.nextDueDate) {
    return {
      scheduled: true,
      principal: slice,
      interest: round2(args.amount - slice),
      days: dayCount(
        advanceByCycle(new Date(args.nextDueDate), args.frequency, -1),
        args.nextDueDate,
      ),
      shortfall: 0,
      excess: 0,
    };
  }
  const interest = round2(Math.min(args.amount, args.accrued));
  const towardsPrincipal = args.amount - interest;
  return {
    scheduled: false,
    interest,
    principal: round2(Math.min(args.outstanding, Math.max(0, towardsPrincipal))),
    days: args.days,
    shortfall: round2(Math.max(0, args.accrued - args.amount)),
    excess: round2(Math.max(0, towardsPrincipal - args.outstanding)),
  };
}
