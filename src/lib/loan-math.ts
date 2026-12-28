/**
 * Standard reducing-balance EMI math, matching how Indian banks compute
 * loan EMIs and per-payment splits.
 *
 * Tenure here is the number of *payment cycles* (not necessarily months).
 * Cycle length is set by `frequency`:
 *   MONTHLY      → 1 month / cycle, 12 cycles / year
 *   QUARTERLY    → 3 months / cycle, 4 cycles / year
 *   HALF_YEARLY  → 6 months / cycle, 2 cycles / year
 *   YEARLY       → 12 months / cycle, 1 cycle / year
 *
 * Formulas (per cycle):
 *   periodic rate r = annualRate / 100 / cyclesPerYear
 *   EMI = P · r · (1+r)^n / ((1+r)^n − 1)
 *   if r == 0  → EMI = P / n        (zero-interest case)
 *
 * Per-payment split (reducing balance):
 *   interest = outstanding · r
 *   principal = EMI − interest
 *   new outstanding = max(0, outstanding − principal)
 *
 * Card EMI with GST on interest (standard Indian bank statement style):
 *   GST is added on top of the interest component each cycle — it does
 *   not change the principal/interest split. Total per-cycle outflow =
 *   EMI + GST, where GST = interest · (gstOnInterest / 100).
 */

export type LoanFrequency = "MONTHLY" | "QUARTERLY" | "HALF_YEARLY" | "YEARLY";

const round2 = (n: number) => Math.round(n * 100) / 100;

export type AmortRow = {
  cycle: number;
  opening: number;
  interest: number;
  principal: number;
  gst: number;
  totalPaid: number;
  closing: number;
};

export function cyclesPerYear(frequency: LoanFrequency): number {
  switch (frequency) {
    case "MONTHLY":
      return 12;
    case "QUARTERLY":
      return 4;
    case "HALF_YEARLY":
      return 2;
    case "YEARLY":
      return 1;
  }
}

export function monthsPerCycle(frequency: LoanFrequency): number {
  return 12 / cyclesPerYear(frequency);
}

export function periodicRate(annualRate: number, frequency: LoanFrequency): number {
  return annualRate / 100 / cyclesPerYear(frequency);
}

/**
 * Standard reducing-balance EMI for the given cycle count + frequency.
 * Returns 0 when inputs are invalid so the caller can hide the preview
 * without exception handling. Rounded to a whole rupee — banks quote
 * EMIs as integers; the last cycle absorbs the rounding residual.
 */
export function calculateEMI(
  principal: number,
  annualRate: number,
  tenureCycles: number,
  frequency: LoanFrequency = "MONTHLY"
): number {
  if (!Number.isFinite(principal) || principal <= 0) return 0;
  if (!Number.isFinite(tenureCycles) || tenureCycles <= 0) return 0;
  if (!Number.isFinite(annualRate) || annualRate < 0) return 0;
  if (annualRate === 0) return Math.round(principal / tenureCycles);
  const r = periodicRate(annualRate, frequency);
  const pow = Math.pow(1 + r, tenureCycles);
  return Math.round((principal * r * pow) / (pow - 1));
}

/**
 * Split a single EMI payment into interest + principal + (optional) GST
 * for one cycle of the chosen frequency. Used to suggest a default split
 * on the pay dialog and to seed the amortization schedule.
 */
export function splitPayment(
  outstanding: number,
  annualRate: number,
  emi: number,
  frequency: LoanFrequency = "MONTHLY",
  gstOnInterestPct: number | null = null
): { interest: number; principal: number; gst: number } {
  if (outstanding <= 0 || emi <= 0) {
    return { interest: 0, principal: 0, gst: 0 };
  }
  const r = periodicRate(annualRate ?? 0, frequency);
  const interestRaw = Math.max(0, outstanding * r);
  // Last EMI may be smaller than the formula EMI because of rounding —
  // clamp to the outstanding so principal never exceeds what's owed.
  const principalRaw = Math.min(outstanding, Math.max(0, emi - interestRaw));
  const interest = round2(interestRaw);
  const principal = round2(principalRaw);
  const gst =
    gstOnInterestPct && gstOnInterestPct > 0
      ? round2(interest * (gstOnInterestPct / 100))
      : 0;
  return { interest, principal, gst };
}

/**
 * Full cycle-by-cycle amortization. Caller can pass `gstOnInterestPct`
 * for card-EMI plans where each statement adds GST on the interest
 * portion.
 */
export function amortizationSchedule(
  principal: number,
  annualRate: number,
  tenureCycles: number,
  frequency: LoanFrequency = "MONTHLY",
  gstOnInterestPct: number | null = null
): AmortRow[] {
  if (principal <= 0 || tenureCycles <= 0) return [];
  const emi = calculateEMI(principal, annualRate, tenureCycles, frequency);
  if (emi <= 0) return [];

  const rows: AmortRow[] = [];
  let balance = principal;
  for (let c = 1; c <= tenureCycles; c++) {
    const split = splitPayment(balance, annualRate, emi, frequency, gstOnInterestPct);
    // Last cycle: absorb residual into principal so balance lands at 0.
    const principalPart = c === tenureCycles ? round2(balance) : split.principal;
    const opening = round2(balance);
    const closing = round2(Math.max(0, balance - principalPart));
    rows.push({
      cycle: c,
      opening,
      interest: split.interest,
      principal: principalPart,
      gst: split.gst,
      totalPaid: round2(principalPart + split.interest + split.gst),
      closing,
    });
    balance = closing;
    if (balance <= 0) break;
  }
  return rows;
}

/**
 * Cycle-by-cycle projection at a FIXED instalment, walked until the balance
 * clears. `amortizationSchedule` derives its own EMI from the cycle count —
 * right for quoting a fresh loan, wrong for projecting an existing one, where
 * the instalment on file is the contract (a bank-quoted EMI is rounded, an
 * `isExisting` outstanding is hand-entered, and under the pay route's policy
 * an ordinary payment never rewrites the EMI). Here the cycle count falls OUT
 * of the walk instead of being fed in, and the final row absorbs the smaller
 * closing payment.
 *
 * Returns [] when `emi` doesn't amortize the balance (it can't outrun the
 * first cycle's interest), so callers can fall back rather than render an
 * endless schedule. `maxCycles` is a safety valve for near-degenerate inputs.
 */
export function amortizationScheduleFixedEmi(
  outstanding: number,
  annualRate: number,
  emi: number,
  frequency: LoanFrequency = "MONTHLY",
  gstOnInterestPct: number | null = null,
  maxCycles = 600
): AmortRow[] {
  if (outstanding <= 0 || emi <= 0) return [];
  const rows: AmortRow[] = [];
  let balance = outstanding;
  for (let c = 1; c <= maxCycles; c++) {
    const split = splitPayment(balance, annualRate, emi, frequency, gstOnInterestPct);
    if (split.principal <= 0) return []; // non-amortizing: EMI ≤ interest
    const opening = round2(balance);
    const closing = round2(Math.max(0, balance - split.principal));
    rows.push({
      cycle: c,
      opening,
      interest: split.interest,
      principal: split.principal,
      gst: split.gst,
      totalPaid: round2(split.principal + split.interest + split.gst),
      closing,
    });
    balance = closing;
    if (balance <= 0) return rows;
  }
  return []; // didn't clear within maxCycles — treat as non-amortizing
}

/**
 * Headline numbers for the form preview: total interest, total GST, and
 * the total amount payable (sum of all per-cycle outflows).
 */
export function loanTotals(
  principal: number,
  annualRate: number,
  tenureCycles: number,
  frequency: LoanFrequency = "MONTHLY",
  gstOnInterestPct: number | null = null
): {
  emi: number;
  totalInterest: number;
  totalGst: number;
  totalPayable: number;
} {
  const schedule = amortizationSchedule(
    principal,
    annualRate,
    tenureCycles,
    frequency,
    gstOnInterestPct
  );
  const totalInterest = round2(schedule.reduce((s, r) => s + r.interest, 0));
  const totalGst = round2(schedule.reduce((s, r) => s + r.gst, 0));
  const emi = calculateEMI(principal, annualRate, tenureCycles, frequency);
  const totalPayable = round2(principal + totalInterest + totalGst);
  return { emi, totalInterest, totalGst, totalPayable };
}

/**
 * The schedule a loan really runs to when the instalment on file is higher
 * than the one its tenure produces.
 *
 * A bank's EMI need not be the formula's: ₹2,914 on ₹2,00,000 at 6.5% clears
 * in 87 instalments although the loan's maturity is 114 away. Counting the
 * instalments paid as `tenure − left`, or quoting the interest of the
 * formula's schedule, then describes a loan nobody is repaying — a loan
 * entered today reads "27 of 114 EMIs paid".
 *
 * Returns the walk from the original principal at `emi` when it clears at
 * least two instalments ahead of the tenure, and null otherwise. A
 * bank-rounded EMI moves the walk by one instalment at most, and an EMI too
 * small for the tenure leaves the tenure as the only count there is.
 */
export function earlyPayoffSchedule(
  principal: number,
  annualRate: number,
  emi: number,
  tenureCycles: number,
  frequency: LoanFrequency = "MONTHLY",
  gstOnInterestPct: number | null = null
): AmortRow[] | null {
  if (principal <= 0 || emi <= 0 || tenureCycles <= 2) return null;
  const rows = amortizationScheduleFixedEmi(
    principal,
    annualRate,
    emi,
    frequency,
    gstOnInterestPct
  );
  return rows.length > 0 && rows.length < tenureCycles - 1 ? rows : null;
}

/** Interest, GST and the total outflow of a schedule on `principal`. */
export function scheduleTotals(
  principal: number,
  rows: AmortRow[]
): { totalInterest: number; totalGst: number; totalPayable: number } {
  const totalInterest = round2(rows.reduce((s, r) => s + r.interest, 0));
  const totalGst = round2(rows.reduce((s, r) => s + r.gst, 0));
  return {
    totalInterest,
    totalGst,
    totalPayable: round2(principal + totalInterest + totalGst),
  };
}

// ── Equal principal repayment ───────────────────────────────────────────────
//
// The other shape a bank term loan takes: every instalment repays the same
// slice of principal, and on top of it the simple interest that accrued on the
// balance over the cycle's actual days (rate × days / 365, to the rupee). The
// instalment is therefore different every cycle and falls through the life of
// the loan — ₹2,914, ₹2,941, ₹2,895 … ₹1,813 on a ₹2,06,446 balance repaid
// ₹1,811 at a time at 6.5%. There is no EMI to amortize; the functions below
// replace `calculateEMI` / `amortizationSchedule` for such a loan.

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole calendar days from `from` to `to`, floored at 0. */
export function dayCount(from: Date, to: Date): number {
  return Math.max(0, Math.round((to.getTime() - from.getTime()) / DAY_MS));
}

/**
 * Simple interest on `outstanding` for the actual days between two dates, on a
 * 365-day year (a leap February still divides by 365), rounded to the rupee
 * the way a bank's schedule states it.
 */
export function dailyInterest(
  outstanding: number,
  annualRate: number,
  from: Date,
  to: Date
): number {
  if (!(outstanding > 0) || !(annualRate > 0)) return 0;
  return Math.round((outstanding * (annualRate / 100) * dayCount(from, to)) / 365);
}

/**
 * Interest from `from` to `to` on a balance that was paid down part-way
 * through: every stretch is charged on the balance as it stood, which is how
 * a lender bills the cycle an extra payment lands in. `outstanding` is the
 * balance now, after every payment listed; with none this is `dailyInterest`.
 */
export function dailyBalanceInterest(args: {
  outstanding: number;
  annualRate: number;
  from: Date;
  to: Date;
  payments?: { paidAt: Date; principal: number }[];
}): number {
  if (!(args.annualRate > 0)) return 0;
  const since = (args.payments ?? [])
    .filter((p) => p.principal > 0 && p.paidAt.getTime() > args.from.getTime())
    .sort((a, b) => a.paidAt.getTime() - b.paidAt.getTime());
  // The balance at `from`: today's, plus everything repaid since.
  let balance = args.outstanding + since.reduce((s, p) => s + p.principal, 0);
  let cursor = args.from;
  let rupeeDays = 0;
  for (const p of since) {
    if (p.paidAt.getTime() > args.to.getTime()) break;
    rupeeDays += Math.max(0, balance) * dayCount(cursor, p.paidAt);
    balance -= p.principal;
    cursor = p.paidAt;
  }
  rupeeDays += Math.max(0, balance) * dayCount(cursor, args.to);
  return Math.round((rupeeDays * (args.annualRate / 100)) / 365);
}

/**
 * Interest a loan runs up before its instalments begin: from the start to one
 * cycle before the first instalment. A lender adds it to the balance when the
 * EMIs start later than one cycle after the start (a moratorium), so its
 * schedule opens on more than the principal. Zero without a first-instalment
 * date, or when that date is one cycle after the start.
 *
 * An estimate — the lender counts from its own disbursement dates, and its
 * figure is the one to enter when it is known.
 */
export function preEmiInterestEstimate(
  principal: number,
  annualRate: number,
  startedAt: Date,
  firstDue: Date | null,
  frequency: LoanFrequency,
): number {
  if (!firstDue || !(principal > 0)) return 0;
  return dailyInterest(
    principal,
    annualRate,
    startedAt,
    advanceByCycle(new Date(firstDue), frequency, -1),
  );
}

/** The slice a loan repays each instalment when none was given: principal ÷ tenure, rounded up. */
export function defaultPrincipalInstalment(
  principal: number,
  tenureCycles: number | null
): number | null {
  if (!(principal > 0) || !tenureCycles || tenureCycles <= 0) return null;
  return Math.ceil(principal / tenureCycles);
}

/**
 * The instalment due on `dueDate`: one slice of principal (the whole balance
 * on the last one) plus the interest of the cycle that date closes.
 */
export function equalPrincipalInstalment(args: {
  outstanding: number;
  annualRate: number;
  principalInstalment: number;
  frequency: LoanFrequency;
  dueDate: Date;
}): { principal: number; interest: number; total: number } {
  if (!(args.outstanding > 0) || !(args.principalInstalment > 0)) {
    return { principal: 0, interest: 0, total: 0 };
  }
  const principal = round2(Math.min(args.outstanding, args.principalInstalment));
  const interest = dailyInterest(
    args.outstanding,
    args.annualRate,
    advanceByCycle(new Date(args.dueDate), args.frequency, -1),
    args.dueDate
  );
  return { principal, interest, total: round2(principal + interest) };
}

/**
 * Every instalment left on an equal-principal loan, dated: row 1 falls on
 * `firstDue`, each later row one cycle on, until the balance clears.
 */
export function equalPrincipalSchedule(args: {
  outstanding: number;
  annualRate: number;
  principalInstalment: number;
  frequency: LoanFrequency;
  firstDue: Date;
  /**
   * The interest of the first instalment when it is not simply one full cycle
   * on the balance — an extra payment landed in the cycle, or interest is
   * already settled part-way into it.
   */
  firstInterest?: number;
  maxCycles?: number;
}): (AmortRow & { dueDate: Date })[] {
  const rows: (AmortRow & { dueDate: Date })[] = [];
  if (!(args.outstanding > 0) || !(args.principalInstalment > 0)) return rows;
  if (Number.isNaN(args.firstDue.getTime())) return rows;
  let balance = round2(args.outstanding);
  for (let c = 1; c <= (args.maxCycles ?? 1200) && balance > 0; c++) {
    const dueDate = advanceByCycle(new Date(args.firstDue), args.frequency, c - 1);
    const inst = equalPrincipalInstalment({
      outstanding: balance,
      annualRate: args.annualRate,
      principalInstalment: args.principalInstalment,
      frequency: args.frequency,
      dueDate,
    });
    const closing = round2(Math.max(0, balance - inst.principal));
    const interest =
      c === 1 && args.firstInterest != null ? args.firstInterest : inst.interest;
    rows.push({
      cycle: c,
      opening: balance,
      interest,
      principal: inst.principal,
      gst: 0,
      totalPaid: round2(inst.principal + interest),
      closing,
      dueDate,
    });
    balance = closing;
  }
  return rows;
}

/**
 * Walk the schedule and count how many EMI cycles the current
 * outstanding has already amortized — used to skip past-paid rows for
 * loans flagged `isExisting`.
 *
 * We pick the cycle whose recomputed balance is *closest* to the entered
 * outstanding rather than the last cycle that stays above it. Both the EMI
 * (rounded to a whole rupee) and the outstanding (entered as a whole rupee
 * off a statement) carry rounding error, so the true post-payment balance
 * routinely lands a rupee or so on either side of the entered figure. A
 * "must stay >= outstanding" check undercounts by one whenever it lands just
 * below; matching the nearest cycle is symmetric and rounding-robust. The
 * balance sequence is monotonically decreasing, so |balance − outstanding|
 * is unimodal — once it starts growing we've passed the best match and stop.
 */
export function countPaidEmis(
  principal: number,
  annualRate: number,
  emi: number,
  tenureCycles: number,
  frequency: LoanFrequency,
  outstanding: number
): number {
  if (tenureCycles <= 0 || emi <= 0 || outstanding >= principal) return 0;
  const r = periodicRate(annualRate, frequency);
  let balance = principal;
  let paid = 0;
  let bestDiff = Math.abs(principal - outstanding);
  for (let i = 1; i <= tenureCycles; i++) {
    const interest = balance * r;
    balance = Math.max(0, balance - (emi - interest));
    const diff = Math.abs(balance - outstanding);
    if (diff < bestDiff) {
      bestDiff = diff;
      paid = i;
    } else {
      break;
    }
    if (balance <= 0) break;
  }
  return paid;
}

/** Advance a date by one EMI cycle for the given frequency. */
export function advanceByCycle(date: Date, frequency: LoanFrequency, cycles = 1): Date {
  const next = new Date(date);
  const m = monthsPerCycle(frequency) * cycles;
  next.setMonth(next.getMonth() + m);
  return next;
}

/**
 * Due dates of a loan whose first instalment is named outright instead of
 * falling one cycle after the start — a moratorium: the bank disburses now
 * and the EMIs begin months later.
 *
 *   next due = first due + the cycles already paid
 *   maturity = the last instalment = first due + (tenure − 1) cycles
 *
 * `tenureCycles` stays the number of instalments, so a 114-month repayment
 * that begins seven months into a ten-year loan is entered as 114, not 120.
 */
export function scheduleFromFirstDue(
  firstDueDate: Date,
  frequency: LoanFrequency,
  tenureCycles: number | null,
  paidCycles = 0,
): { nextDueDate: Date; maturityAt: Date | null } {
  return {
    nextDueDate: advanceByCycle(firstDueDate, frequency, Math.max(0, paidCycles)),
    maturityAt:
      tenureCycles && tenureCycles > 0
        ? advanceByCycle(firstDueDate, frequency, tenureCycles - 1)
        : null,
  };
}

/**
 * Cycles from `from` to `to`, to the nearest whole cycle — a date a few days
 * off the grid (a maturity quoted as the 25th on a loan due on the 22nd) still
 * counts as that cycle. Negative when `to` is earlier.
 */
export function cyclesBetween(from: Date, to: Date, frequency: LoanFrequency): number {
  const months =
    (to.getFullYear() - from.getFullYear()) * 12 +
    (to.getMonth() - from.getMonth()) +
    (to.getDate() - from.getDate()) / 30;
  return Math.round(months / monthsPerCycle(frequency));
}

/**
 * Closed-form inverse of `splitPayment`: given the loan's outstanding
 * AFTER a payment was applied and the gross payment amount, return the
 * principal portion that should be added back to outstanding when that
 * payment is reversed (e.g. the linked transaction is being deleted).
 *
 *   outstandingBefore × (1 + r) − amount = newOutstanding
 *   ⇒  outstandingBefore = (newOutstanding + amount) / (1 + r)
 *   ⇒  principalDrop = outstandingBefore − newOutstanding
 *
 * For zero-interest loans the principal drop equals the gross amount.
 * The result is approximate when the original payment used a manual
 * principal/interest override or when subsequent payments have applied
 * since — the error is bounded and never under-restores outstanding.
 */
export function reverseLoanPaymentPrincipal(
  newOutstanding: number,
  amount: number,
  annualRate: number,
  frequency: LoanFrequency = "MONTHLY"
): number {
  if (amount <= 0) return 0;
  if (!annualRate || annualRate <= 0) return amount;
  const r = periodicRate(annualRate, frequency);
  const before = (newOutstanding + amount) / (1 + r);
  return Math.max(0, before - newOutstanding);
}
