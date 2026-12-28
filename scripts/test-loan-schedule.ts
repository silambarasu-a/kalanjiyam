/**
 * Unit checks for the dated EMI schedule of a loan that names its first
 * instalment (a moratorium). No DB, no network.
 *
 *   npx tsx scripts/test-loan-schedule.ts
 */
import assert from "node:assert/strict";
import { advanceByCycle, cyclesBetween, scheduleFromFirstDue } from "../src/lib/loan-math";
import { accrualAnchor, accrueCycleInterest } from "../src/lib/loan-accrual";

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

console.log(`✓ ${passed} loan schedule checks passed`);
