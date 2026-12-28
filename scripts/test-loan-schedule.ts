/**
 * Unit checks for the dated EMI schedule of a loan that names its first
 * instalment (a moratorium). No DB, no network.
 *
 *   npx tsx scripts/test-loan-schedule.ts
 */
import assert from "node:assert/strict";
import {
  advanceByCycle,
  calculateEMI,
  cyclesBetween,
  dailyInterest,
  defaultPrincipalInstalment,
  earlyPayoffSchedule,
  equalPrincipalInstalment,
  equalPrincipalSchedule,
  loanTotals,
  preEmiInterestEstimate,
  scheduleFromFirstDue,
  scheduleTotals,
} from "../src/lib/loan-math";
import {
  accrualAnchor,
  accrueCycleInterest,
  equalPrincipalAccrued,
  equalPrincipalDue,
  isInstalmentAmount,
  splitEqualPrincipalPayment,
} from "../src/lib/loan-accrual";

let passed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
  } catch (e) {
    console.error(`✗ ${name}`);
    throw e;
  }
}

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

test("first EMI seven months after the start, 114 instalments", () => {
  const s = scheduleFromFirstDue(day("2027-05-22"), "MONTHLY", 114);
  assert.equal(ymd(s.nextDueDate), "2027-05-22");
  assert.equal(ymd(s.maturityAt), "2036-10-22");
});

test("the next due counts the instalments already paid", () => {
  assert.equal(ymd(scheduleFromFirstDue(day("2027-05-22"), "MONTHLY", 114, 3).nextDueDate), "2027-08-22");
  assert.equal(ymd(scheduleFromFirstDue(day("2027-05-22"), "MONTHLY", 114, -2).nextDueDate), "2027-05-22");
});

test("other cadences and a loan with no tenure", () => {
  const q = scheduleFromFirstDue(day("2027-01-15"), "QUARTERLY", 8, 1);
  assert.deepEqual([ymd(q.nextDueDate), ymd(q.maturityAt)], ["2027-04-15", "2028-10-15"]);
  assert.equal(scheduleFromFirstDue(day("2027-01-15"), "MONTHLY", null).maturityAt, null);
  assert.equal(ymd(scheduleFromFirstDue(day("2027-01-15"), "YEARLY", 1).maturityAt), "2027-01-15");
});

test("a maturity date reads back as a number of cycles", () => {
  // first EMI → last EMI is tenure − 1 cycles
  assert.equal(cyclesBetween(day("2027-05-22"), day("2036-10-22"), "MONTHLY") + 1, 114);
  // start → maturity is the tenure itself
  assert.equal(cyclesBetween(day("2026-10-22"), day("2036-10-22"), "MONTHLY"), 120);
  // a few days off the grid still lands on that cycle
  assert.equal(cyclesBetween(day("2027-05-22"), day("2036-10-25"), "MONTHLY"), 113);
  assert.equal(cyclesBetween(day("2027-05-22"), day("2036-10-15"), "MONTHLY"), 113);
  assert.equal(cyclesBetween(day("2027-01-15"), day("2028-10-15"), "QUARTERLY"), 7);
  assert.ok(cyclesBetween(day("2027-05-22"), day("2027-01-22"), "MONTHLY") < 0);
  // and the date the tenure gives is the one that was typed
  assert.equal(ymd(advanceByCycle(day("2027-05-22"), "MONTHLY", 113)), "2036-10-22");
});

test("the first EMI is charged one cycle of interest, not the moratorium", () => {
  // No payment yet: interest runs from the start of the cycle the first due
  // date closes, however long ago the loan began.
  const anchor = accrualAnchor({
    startedAt: day("2026-10-22"),
    nextDueDate: day("2027-05-22"),
    frequency: "MONTHLY",
    entries: [],
  });
  assert.equal(ymd(anchor), "2027-04-22");
  const a = accrueCycleInterest({ outstanding: 200000, annualRate: 6.5, frequency: "MONTHLY", from: anchor, to: day("2027-05-22") });
  assert.equal(a.fraction, 1);
  assert.equal(a.interest, 1083.33);
});

test("a bank EMI above the formula's clears the loan before its tenure", () => {
  // ₹2,00,000 at 6.5% over 114 months is ₹2,356 by the formula; the bank
  // charges ₹2,914, which clears it in 87 instalments.
  assert.equal(calculateEMI(200000, 6.5, 114, "MONTHLY"), 2356);
  const early = earlyPayoffSchedule(200000, 6.5, 2914, 114, "MONTHLY");
  assert.ok(early);
  assert.equal(early.length, 87);
  assert.equal(early[0].interest, 1083.33);
  assert.equal(early[early.length - 1].closing, 0);
  // the last instalment is the remainder, not a full EMI
  assert.ok(early[early.length - 1].totalPaid < 2914);
  const t = scheduleTotals(200000, early);
  const paid = early.reduce((s, r) => s + r.totalPaid, 0);
  assert.ok(Math.abs(t.totalPayable - paid) < 1, `${t.totalPayable} vs ${paid}`);
  assert.equal(t.totalGst, 0);
  // far less interest than the formula's 114-month schedule
  assert.ok(t.totalInterest < loanTotals(200000, 6.5, 114, "MONTHLY").totalInterest - 15000);
});

test("the tenure stands when the EMI is the formula's, rounded, or too small", () => {
  assert.equal(earlyPayoffSchedule(200000, 6.5, 2356, 114, "MONTHLY"), null);
  // a bank's rounding moves the walk by an instalment at most
  assert.equal(earlyPayoffSchedule(200000, 6.5, 2357, 114, "MONTHLY"), null);
  assert.equal(earlyPayoffSchedule(200000, 6.5, 2360, 114, "MONTHLY"), null);
  // an EMI below the formula's runs past the tenure
  assert.equal(earlyPayoffSchedule(200000, 6.5, 2000, 114, "MONTHLY"), null);
  // an EMI that cannot cover the interest never clears
  assert.equal(earlyPayoffSchedule(200000, 6.5, 1000, 114, "MONTHLY"), null);
  assert.equal(earlyPayoffSchedule(0, 6.5, 2914, 114, "MONTHLY"), null);
  assert.equal(earlyPayoffSchedule(200000, 6.5, 0, 114, "MONTHLY"), null);
  // every standard loan keeps its tenure, whatever the cadence
  for (const [p, r, n, f] of [
    [100000, 12, 12, "MONTHLY"],
    [1200000, 8.75, 180, "MONTHLY"],
    [500000, 10, 20, "QUARTERLY"],
    [300000, 9, 5, "YEARLY"],
    [50000, 0, 10, "MONTHLY"],
  ] as const) {
    assert.equal(earlyPayoffSchedule(p, r, calculateEMI(p, r, n, f), n, f), null, `${p} ${r} ${n} ${f}`);
  }
});

// A bank's own equal-principal schedule: ₹2,06,446 repaid ₹1,811 at a time at
// 6.5%, first instalment 22 May 2027, last 22 Oct 2036. The interest column of
// its 114 instalments, in order.
const BANK_INTEREST = [
  1103, 1130, 1084, 1110, 1100, 1055, 1080, 1035, 1060, 1050, 973, 1030, 987, 1010, 967, 990, 980, 938, 960,
  919, 940, 930, 831, 910, 871, 890, 851, 870, 860, 822, 840, 803, 820, 810, 722, 790, 755, 770, 735, 750,
  740, 706, 720, 687, 700, 690, 614, 670, 639, 650, 619, 630, 620, 590, 600, 571, 580, 570, 524, 550, 522,
  530, 503, 510, 500, 474, 480, 455, 460, 450, 397, 430, 406, 410, 387, 390, 380, 358, 360, 339, 340, 330,
  289, 310, 290, 290, 271, 270, 260, 242, 240, 222, 220, 210, 181, 190, 174, 170, 155, 150, 140, 126, 120,
  106, 100, 90, 75, 70, 58, 50, 39, 30, 20, 10,
];

test("an equal-principal schedule reproduces the bank's, instalment for instalment", () => {
  assert.equal(BANK_INTEREST.length, 114);
  const rows = equalPrincipalSchedule({
    outstanding: 206446,
    annualRate: 6.5,
    principalInstalment: 1811,
    frequency: "MONTHLY",
    firstDue: day("2027-05-22"),
  });
  assert.equal(rows.length, 114);
  assert.equal(ymd(rows[0].dueDate), "2027-05-22");
  assert.equal(ymd(rows[113].dueDate), "2036-10-22");
  // every slice is ₹1,811 but the last, which is what is left
  assert.ok(rows.slice(0, 113).every((r) => r.principal === 1811));
  assert.equal(rows[113].principal, 1803);
  assert.equal(rows[113].closing, 0);
  const off = rows
    .map((r, i) => ({ n: i + 1, due: ymd(r.dueDate), ours: r.interest, bank: BANK_INTEREST[i] }))
    .filter((x) => x.ours !== x.bank);
  assert.deepEqual(off, []);
  // the instalments the bank lists: 2,914 first, then 2,941, 2,895 … 1,813 last
  assert.deepEqual(rows.slice(0, 3).map((r) => r.totalPaid), [2914, 2941, 2895]);
  assert.equal(rows[113].totalPaid, 1813);
  assert.equal(rows.reduce((s, r) => s + r.totalPaid, 0), 270826);
  assert.equal(rows.reduce((s, r) => s + r.interest, 0), 64380);
});

test("equal-principal interest runs on actual days over a 365-day year", () => {
  // 30 and 31 days, and a leap February still over 365
  assert.equal(dailyInterest(206446, 6.5, day("2027-04-22"), day("2027-05-22")), 1103);
  assert.equal(dailyInterest(204635, 6.5, day("2027-05-22"), day("2027-06-22")), 1130);
  assert.equal(dailyInterest(188336, 6.5, day("2028-02-22"), day("2028-03-22")), 973);
  assert.equal(dailyInterest(0, 6.5, day("2027-04-22"), day("2027-05-22")), 0);
  assert.equal(dailyInterest(100000, 0, day("2027-04-22"), day("2027-05-22")), 0);
  assert.equal(dailyInterest(100000, 6.5, day("2027-05-22"), day("2027-04-22")), 0);

  const next = equalPrincipalInstalment({ outstanding: 206446, annualRate: 6.5, principalInstalment: 1811, frequency: "MONTHLY", dueDate: day("2027-05-22") });
  assert.deepEqual(next, { principal: 1811, interest: 1103, total: 2914 });
  // the last instalment repays what is left
  const last = equalPrincipalInstalment({ outstanding: 1803, annualRate: 6.5, principalInstalment: 1811, frequency: "MONTHLY", dueDate: day("2036-10-22") });
  assert.deepEqual(last, { principal: 1803, interest: 10, total: 1813 });
  assert.equal(equalPrincipalInstalment({ outstanding: 0, annualRate: 6.5, principalInstalment: 1811, frequency: "MONTHLY", dueDate: day("2036-10-22") }).total, 0);

  // other cadences: a quarter of interest on a quarterly loan
  const q = equalPrincipalSchedule({ outstanding: 100000, annualRate: 8, principalInstalment: 25000, frequency: "QUARTERLY", firstDue: day("2027-04-01") });
  assert.equal(q.length, 4);
  assert.equal(q[0].interest, Math.round((100000 * 0.08 * 90) / 365)); // 1 Jan → 1 Apr
  assert.deepEqual(q.map((r) => ymd(r.dueDate)), ["2027-04-01", "2027-07-01", "2027-10-01", "2028-01-01"]);
  // interest-free: just the slices
  const z = equalPrincipalSchedule({ outstanding: 1000, annualRate: 0, principalInstalment: 300, frequency: "MONTHLY", firstDue: day("2027-01-10") });
  assert.deepEqual(z.map((r) => r.totalPaid), [300, 300, 300, 100]);
  assert.deepEqual(equalPrincipalSchedule({ outstanding: 1000, annualRate: 5, principalInstalment: 0, frequency: "MONTHLY", firstDue: day("2027-01-10") }), []);

  // interest before the first instalment: start → one cycle before it
  assert.equal(preEmiInterestEstimate(200000, 6.5, day("2026-10-15"), day("2027-05-22"), "MONTHLY"), Math.round((200000 * 0.065 * 189) / 365));
  assert.equal(preEmiInterestEstimate(200000, 6.5, day("2026-10-15"), day("2027-05-22"), "MONTHLY"), 6732);
  // no moratorium, no first date, no principal: nothing to add
  assert.equal(preEmiInterestEstimate(200000, 6.5, day("2026-10-15"), day("2026-11-15"), "MONTHLY"), 0);
  assert.equal(preEmiInterestEstimate(200000, 6.5, day("2026-10-15"), null, "MONTHLY"), 0);
  assert.equal(preEmiInterestEstimate(0, 6.5, day("2026-10-15"), day("2027-05-22"), "MONTHLY"), 0);
  assert.equal(preEmiInterestEstimate(200000, 0, day("2026-10-15"), day("2027-05-22"), "MONTHLY"), 0);

  assert.equal(defaultPrincipalInstalment(206446, 114), 1811);
  assert.equal(defaultPrincipalInstalment(200000, 114), 1755);
  assert.equal(defaultPrincipalInstalment(200000, null), null);
});

// The solar loan as it stands before its first instalment: ₹2,06,446 owed,
// ₹1,811 of principal a month, ₹2,914 due on 22 May 2027.
const SOLAR = {
  outstanding: 206446,
  principalInstalment: 1811,
  instalment: 2914,
  nextDueDate: day("2027-05-22"),
  frequency: "MONTHLY" as const,
};

test("equal principal: the instalment that is due repays its slice, whatever day it lands", () => {
  const pay = (paidAt: string, amount = 2914, extra = false, accrued = 1103, days = 30) =>
    splitEqualPrincipalPayment({ ...SOLAR, amount, paidAt: day(paidAt), extra, accrued, days });

  assert.deepEqual(pay("2027-05-22"), { scheduled: true, principal: 1811, interest: 1103, days: 30, shortfall: 0, excess: 0 });
  // a debit two days early or three days late is still that instalment
  assert.equal(pay("2027-05-20").principal, 1811);
  assert.equal(pay("2027-05-25").principal, 1811);
  // the bank charged a few rupees more: the slice holds, the interest takes it
  assert.deepEqual(
    [pay("2027-05-22", 2920).scheduled, pay("2027-05-22", 2920).principal, pay("2027-05-22", 2920).interest],
    [true, 1811, 1109],
  );
  // the same amount early in the cycle is not the instalment: interest first
  const early = pay("2027-05-02", 2914, false, 368, 10);
  assert.deepEqual([early.scheduled, early.interest, early.principal], [false, 368, 2546]);
  // a part-payment settles what it can of the interest
  const part = pay("2027-05-22", 1000);
  assert.deepEqual([part.scheduled, part.interest, part.principal, part.shortfall], [false, 1000, 0, 103]);
  // the last instalment repays what is left
  const last = splitEqualPrincipalPayment({
    ...SOLAR, outstanding: 1803, instalment: 1813, nextDueDate: day("2036-10-22"),
    amount: 1813, paidAt: day("2036-10-22"), extra: false, accrued: 10, days: 30,
  });
  assert.deepEqual([last.scheduled, last.principal, last.interest], [true, 1803, 10]);

  assert.equal(isInstalmentAmount(2914, 2914), true);
  assert.equal(isInstalmentAmount(2890, 2914), true);
  assert.equal(isInstalmentAmount(2880, 2914), false);
  assert.equal(isInstalmentAmount(2950, 2914), false);
  assert.equal(isInstalmentAmount(2914, null), false);
});

test("equal principal: an extra payment goes to principal and the next instalment is charged day by day", () => {
  // marked extra: all principal, no interest settled — even at the instalment's amount on its due date
  const extra = splitEqualPrincipalPayment({ ...SOLAR, amount: 50000, paidAt: day("2027-05-07"), extra: true, accrued: 551, days: 15 });
  assert.deepEqual(extra, { scheduled: false, principal: 50000, interest: 0, days: 0, shortfall: 0, excess: 0 });
  const sameAsInstalment = splitEqualPrincipalPayment({ ...SOLAR, amount: 2914, paidAt: day("2027-05-22"), extra: true, accrued: 1103, days: 30 });
  assert.deepEqual([sameAsInstalment.scheduled, sameAsInstalment.principal, sameAsInstalment.interest], [false, 2914, 0]);
  // one that would clear the loan is a payoff: it settles its interest
  const payoff = splitEqualPrincipalPayment({ ...SOLAR, amount: 206446 + 551, paidAt: day("2027-05-07"), extra: true, accrued: 551, days: 15 });
  assert.deepEqual([payoff.interest, payoff.principal, payoff.excess], [551, 206446, 0]);

  const base = { annualRate: 6.5, startedAt: day("2026-10-15"), frequency: "MONTHLY" as const };
  // no payments yet: a plain cycle on the balance
  assert.deepEqual(
    equalPrincipalDue({ ...base, outstanding: 206446, principalInstalment: 1811, nextDueDate: day("2027-05-22"), entries: [] }),
    { principal: 1811, interest: 1103, total: 2914 },
  );
  // ₹50,000 extra on 7 May: 15 days at 2,06,446 and 15 at 1,56,446
  const afterExtra = [{ paidAt: day("2027-05-07"), periodTo: day("2027-05-07"), interestAmount: 0, principalAmount: 50000 }];
  const due = equalPrincipalDue({ ...base, outstanding: 156446, principalInstalment: 1811, nextDueDate: day("2027-05-22"), entries: afterExtra });
  assert.equal(due.interest, Math.round(((206446 * 15 + 156446 * 15) * 0.065) / 365));
  assert.deepEqual(due, { principal: 1811, interest: 969, total: 2780 });
  // asked part-way: only the days so far, the step included
  const mid = equalPrincipalAccrued({ ...base, outstanding: 156446, nextDueDate: day("2027-05-22"), entries: afterExtra, to: day("2027-05-12") });
  assert.deepEqual(
    [ymd(mid.anchor), mid.days, mid.interest],
    ["2027-04-22", 20, Math.round(((206446 * 15 + 156446 * 5) * 0.065) / 365)],
  );
  // once that instalment is paid, interest runs from its due date and the extra is behind it
  const paid = [
    ...afterExtra,
    { paidAt: day("2027-05-21"), periodTo: day("2027-05-22"), interestAmount: 969, principalAmount: 1811 },
  ];
  assert.deepEqual(
    equalPrincipalDue({ ...base, outstanding: 154635, principalInstalment: 1811, nextDueDate: day("2027-06-22"), entries: paid }),
    { principal: 1811, interest: Math.round((154635 * 0.065 * 31) / 365), total: 1811 + Math.round((154635 * 0.065 * 31) / 365) },
  );
  // an extra payment made after the due date does not lower the interest already due
  const lateExtra = [{ paidAt: day("2027-05-25"), periodTo: day("2027-05-25"), interestAmount: 0, principalAmount: 50000 }];
  assert.equal(
    equalPrincipalDue({ ...base, outstanding: 156446, principalInstalment: 1811, nextDueDate: day("2027-05-22"), entries: lateExtra }).interest,
    1103,
  );
  assert.equal(equalPrincipalDue({ ...base, outstanding: 0, principalInstalment: 1811, nextDueDate: day("2027-05-22"), entries: [] }).total, 0);
});

console.log(`✓ ${passed} loan schedule checks passed`);
