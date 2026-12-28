/**
 * Unit checks for the bank-alert parser, the Telegram reply grammar and the
 * name matchers. No DB, no network.
 *
 *   npx tsx scripts/test-bank-alerts.ts
 *
 * The fixtures follow real alert layouts; every number and name in them is
 * made up.
 */
import assert from "node:assert/strict";
import { parseAlert, parseBankDate, type ParsedTransaction } from "../src/lib/bank-alerts/parse";
import { allocateShares, parseReply, type ReplyMember } from "../src/lib/bank-alerts/reply";
import { categoryFromPayee, contactFromPayee, matchCategory, matchContact } from "../src/lib/bank-alerts/match";
import { verifyInitData } from "../src/lib/bank-alerts/telegram";
import { cardPostingAccount } from "../src/lib/bank-alerts/funds";
import { fundFit, parseInvestEmail, pickHolding } from "../src/lib/bank-alerts/parse-invest";
import { findPairs, hintFromPayee, nameWords, walletPhrase, type InsightAlert } from "../src/lib/bank-alerts/insights";
import { createHmac } from "node:crypto";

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

const at = "2026-11-25T12:43:13.000Z";
function tx(sender: string, body: string, subject = "Alert"): ParsedTransaction {
  const p = parseAlert({ sender, subject, body, receivedAt: at });
  assert.equal(p.kind, "TRANSACTION", `expected a transaction, got ${JSON.stringify(p)}`);
  return p as ParsedTransaction;
}
function kindOf(sender: string, body: string, subject = "Alert") {
  return parseAlert({ sender, subject, body, receivedAt: at }).kind;
}

const HDFC = "HDFC Bank InstaAlerts <alerts@hdfcbank.bank.in>";

// ── dates ────────────────────────────────────────────────────────────────
test("bank dates", () => {
  assert.equal(parseBankDate("25-11-26"), "2026-11-25");
  assert.equal(parseBankDate("05/11/2026"), "2026-11-05");
  assert.equal(parseBankDate("22 Nov, 2026"), "2026-11-22");
  assert.equal(parseBankDate("Nov 09, 2026"), "2026-11-09");
  assert.equal(parseBankDate("15-Nov-2026"), "2026-11-15");
  assert.equal(parseBankDate("2026-12-04"), "2026-12-04");
  assert.equal(parseBankDate("31-13-2026"), null);
});

// ── HDFC ─────────────────────────────────────────────────────────────────
test("HDFC RuPay credit card UPI", () => {
  const p = tx(
    HDFC,
    "￼\n\nDear Customer,\n\nTransaction Details:\nRs.420.00 has been debited from your RuPay Credit Card (ending 1111)\nPaid to ********1234@cub\nDate: 25-11-26\nUPI Transaction Reference Number: 181300000001\n",
  );
  assert.deepEqual(
    [p.bank, p.instrument, p.last4, p.direction, p.amount, p.occurredOn, p.counterparty, p.reference, p.channel],
    ["HDFC", "CREDIT_CARD", "1111", "DEBIT", 420, "2026-11-25", "********1234@cub", "181300000001", "UPI"],
  );
});

test("HDFC account UPI debit", () => {
  const p = tx(HDFC, "Dear Customer, Rs.2800.30 is debited from your account ending 2222 towards VPA *****club@axisb (CRED Club) on 01-11-26. Your UPI transaction reference number is 530000000002.");
  assert.deepEqual(
    [p.instrument, p.last4, p.direction, p.amount, p.occurredOn, p.counterparty, p.reference],
    ["ACCOUNT", "2222", "DEBIT", 2800.3, "2026-11-01", "CRED Club", "530000000002"],
  );
});

test("HDFC account credit", () => {
  const p = tx(
    HDFC,
    "We're writing to inform you that Rs.16500.00 has been successfully credited to your HDFC Bank account ending in 2222.\n\nTransaction Details: \na. Date: 21-11-26 \nb. Sender: Mr TEST PERSON (VPA: *******.abc@okicici) \nc. UPI Reference No.: 632500000003 \n",
  );
  assert.deepEqual(
    [p.direction, p.amount, p.occurredOn, p.counterparty, p.reference],
    ["CREDIT", 16500, "2026-11-21", "Mr TEST PERSON", "632500000003"],
  );
});

test("HDFC ATM withdrawal", () => {
  const p = tx(HDFC, "Thank you for using your HDFC Bank Debit Card ending 3333 for ATM withdrawal for Rs 6500.00 in MADURAI at ANNA NAGAR on 21-11-2026 17:42:57. After the above transaction…");
  assert.deepEqual([p.instrument, p.last4, p.channel, p.amount, p.occurredOn], ["DEBIT_CARD", "3333", "ATM", 6500, "2026-11-21"]);
});

test("HDFC NEFT to payee", () => {
  const p = tx(HDFC, "Rs. 50,000.00 has been deducted from your HDFC Bank account ending in XX2222 for a transfer to payee Test Payee via NEFT using HDFC Bank Online Banking.");
  assert.deepEqual([p.amount, p.counterparty, p.channel, p.occurredOn], [50000, "Test Payee", "NEFT", "2026-11-25"]);
});

test("HDFC credit card purchase", () => {
  const p = tx(HDFC, "We would like to inform you that Rs. 2221.46 has been debited from your HDFC Bank Credit Card ending 4444 towards PTM*TEST RETAIL on 15 Nov, 2026 at 16:06:25.");
  assert.deepEqual([p.instrument, p.last4, p.amount, p.counterparty, p.occurredOn], ["CREDIT_CARD", "4444", 2221.46, "PTM*TEST RETAIL", "2026-11-15"]);
});

test("HDFC card charge without OTP", () => {
  const p = tx(HDFC, "Thank you for using your HDFC Bank Card XX4444 for Rs. 89.0 at YOUTUBE on 14-11-2026 19:52:28. Please note that this transaction was conducted without OTP/PIN.");
  assert.deepEqual([p.instrument, p.amount, p.counterparty], ["CARD", 89, "YOUTUBE"]);
});

test("HDFC card refund", () => {
  const p = tx(HDFC, "A transaction reversal of Rs. 943.95 has been initiated to your HDFC Bank Credit Card ending 4444 From Merchant: PAY*TESTBUS Date Time: 27 Sep, 2026 at 11:27:53 Please allow up to 48 hours");
  assert.deepEqual([p.direction, p.isRefund, p.amount, p.counterparty, p.occurredOn], ["CREDIT", true, 943.95, "PAY*TESTBUS", "2026-09-27"]);
});

test("HDFC IMPS transfer out", () => {
  const p = tx(
    HDFC,
    "￼ ￼ Dear Customer, Greetings from HDFC Bank! INR 1,00,000.00 has been debited from your account ending xxxxxxxxxx2222 on 04-12-26 and credited to the account ending xxxxxxxxxx3333 via IMPS. IMPS Reference No: 433800000004 Available Balance: INR 53,395.02 Did you know? You can pay your utility bills automatically using BillPay.",
    "View: Account update for your HDFC Bank A/c",
  );
  assert.deepEqual(
    [p.instrument, p.last4, p.direction, p.amount, p.occurredOn, p.counterparty, p.reference, p.channel],
    ["ACCOUNT", "2222", "DEBIT", 100000, "2026-12-04", "A/c ending 3333", "433800000004", "IMPS"],
  );
});

test("HDFC notices are ignored", () => {
  assert.equal(kindOf(HDFC, "There is an upcoming E-mandate (Auto payment) of INR 149.00 for Spotify. Amount will be debited from your HDFC Bank Credit Card ending 4444 on 26/11/2026."), "IGNORED");
  assert.equal(kindOf(HDFC, "Your YouTube bill, set up through E-mandate (Auto payment), has been successfully paid using your HDFC Bank Credit Card ending 4444. Transaction Details: Amount: INR 89.00"), "IGNORED");
  assert.equal(kindOf(HDFC, "You have successfully deleted payee X from your HDFC Bank Online Banking."), "IGNORED");
});

// ── ICICI ────────────────────────────────────────────────────────────────
test("ICICI credit card purchase", () => {
  const p = tx("credit_cards@icici.bank.in", "Your ICICI Bank Credit Card XX5555 has been used for a transaction of INR 2,725.48 on Nov 09, 2026 at 01:01:14. Info: TEST INSURANCE. The Available Credit Limit…");
  assert.deepEqual([p.instrument, p.last4, p.amount, p.occurredOn, p.counterparty], ["CREDIT_CARD", "5555", 2725.48, "2026-11-09", "TEST INSURANCE"]);
});

test("ICICI payment received and SI confirmation are ignored", () => {
  assert.equal(kindOf("credit_cards@icici.bank.in", "We have received payment of INR 6,273.00 on your ICICI Bank Credit Card account 4315 XXXX XXXX 5555 on 15-Nov-2026."), "IGNORED");
  assert.equal(kindOf("cards@icici.bank.in", "We have successfully processed your payment of INR 943.00 towards Amazon Utility, with Standing Instruction YhX8, on 10/11/2026, through your ICICI Bank Credit Card 5555."), "IGNORED");
});

// ── IDFC / Canara / RBL / CUB ───────────────────────────────────────────
test("IDFC account and ATM", () => {
  const a = tx("IDFC FIRST Bank <transaction.alerts@idfcfirstbank.com>", "Dear Customer, Your A/C XXXXXXX6666 has been debited by INR 15,000.00 on 20/10/2026 14:52. New balance is INR 3,350.00CR. Always You First, Team IDFC FIRST Bank");
  assert.deepEqual([a.last4, a.direction, a.amount, a.occurredOn, a.counterparty], ["6666", "DEBIT", 15000, "2026-10-20", null]);
  const c = tx("transaction.alerts@idfcfirstbank.com", "Your A/C XXXXXXX6666 has been credited with INR 6,500.00 on 20/11/2026 15:47. New balance is INR 19,873.00CR.");
  assert.equal(c.direction, "CREDIT");
  const atm = tx("transaction.alerts@idfcfirstbank.com", "You have withdrawn INR 5,000.00 from ATM TST01396 with Trnx ID/RRN 630900000004 using IDFC FIRST Bank debit card on 05/11/2026. Locate our nearest ATMs");
  assert.deepEqual([atm.instrument, atm.last4, atm.channel, atm.reference], ["DEBIT_CARD", null, "ATM", "630900000004"]);
});

test("Canara UPI, mobile banking and NEFT", () => {
  const d = tx("canarabank@canarabank.com", "An amount of INR 2,800.00 has been DEBITED on 18/11/26 from your account XXX777 to TEST BROKER with UPI Ref No.:130200000005. Total Available Balance INR 3,224.67.");
  assert.deepEqual([d.last4, d.direction, d.amount, d.counterparty, d.reference, d.channel], ["777", "DEBIT", 2800, "TEST BROKER", "130200000005", "UPI"]);
  const mb = tx("canarabank@canarabank.com", "An amount of INR 1.00 has been CREDITED on 14/10/26 to your account XXX777 from PENNY VERIFY with Mobile Banking Ref No.:628700000006.");
  assert.deepEqual([mb.direction, mb.channel], ["CREDIT", "NETBANKING"]);
  const n = tx("canarabank@canarabank.com", "An amount of INR 5,000.00 has been credited to XXX777 on 01/11/2026 towards NEFT by Sender TEST SENDER, IFSC HDFC0000001, Sender A/c XXXX1234, UTR HDFCH00000000007, Total Avail. Bal INR 6799.67");
  assert.deepEqual([n.direction, n.counterparty, n.reference, n.channel], ["CREDIT", "TEST SENDER", "HDFCH00000000007", "NEFT"]);
});

test("RBL card swipe; payment received ignored", () => {
  const p = tx("RBL Bank <RBLAlerts@rbl.bank.in>", "￼ INR1,179.59 spent at TEST FUELS on RBL Bank credit card (8888) on 22-11-2026.AVL limit- INR175,259.96.");
  assert.deepEqual([p.last4, p.amount, p.counterparty, p.occurredOn], ["8888", 1179.59, "TEST FUELS", "2026-11-22"]);
  assert.equal(kindOf("RBLAlerts@rbl.bank.in", "A payment of Rs.6125.00 has been received towards your RBL Bank Credit Card ending with 88 on 01-11-2026 through BBPS."), "IGNORED");
});

test("City Union fund transfer", () => {
  const p = tx(
    "noreply@cityunionbank.in",
    "Transaction Details :\nFrom Account Number\nSB-500100009999XXX of TEST USER\nTo Account Number\n058000000000XXX of Mr. TEST PAYEE\nAmount\nRs. 1300.00\nReference No.\n316400001\nRemarks\nnull\nDate\n03/11/2026 \n",
  );
  assert.deepEqual([p.last4, p.amount, p.counterparty, p.reference, p.occurredOn], ["9999", 1300, "Mr. TEST PAYEE", "316400001", "2026-11-03"]);
});

test("City Union fund transfer with the remark left empty or filled in", () => {
  const body = (remarks: string) =>
    `Your Request for Online Fund Transfer is effected successfully .\n\nTransaction Details :\n\nFrom Account Number\nSB-500100009999XXX of TEST USER\nTo Account Number\n058000000000XXX of Mr. TEST PAYEE\nAmount\nRs. 14500.00\nReference No.\n640800001\nRemarks\n${remarks}\nDate\n25/12/2026 \n\n\nWith Warm Regards,\n\nNet Banking Admin,\n`;
  const empty = tx("noreply@cityunionbank.in", body(""));
  assert.deepEqual(
    [empty.last4, empty.direction, empty.amount, empty.counterparty, empty.reference, empty.occurredOn, empty.channel],
    ["9999", "DEBIT", 14500, "Mr. TEST PAYEE", "640800001", "2026-12-25", "NETBANKING"],
  );
  const filled = tx("noreply@cityunionbank.in", body("house rent"));
  assert.deepEqual([filled.amount, filled.counterparty, filled.occurredOn], [14500, "Mr. TEST PAYEE · house rent", "2026-12-25"]);
});

test("City Union NEFT payment", () => {
  const p = tx(
    "noreply@cityunionbank.in",
    "Dear Customer,\nRef : CITY UNION BANK ONLINE NEFT FUND TRANSFER - CONFIRMATION ( Bank Customer ID: 0000XXX )\n\nYour Request for NEFT Payment is effected successfully .\n\nBeneficiary Details : \n\nName\nTEST PAYEE\nAccount Number\nXXXX111\nBank Name\nHDFC BANK\nBranch Name\nTEST BRANCH ROAD\n\n\nTransaction Details : \n\nFrom Account Number\nXXXX999\nAmount\nRs. 500000.00\nCommission\nRs. 0.00\nGST Charges\nRs. 0.00\nUTR No\nCIUBH00000000001\nDate and Time\n2026-12-04\n\n\nWith Warm Regards,\n",
    "Your  NEFT transaction is effected",
  );
  assert.deepEqual(
    [p.bank, p.instrument, p.last4, p.direction, p.amount, p.occurredOn, p.counterparty, p.reference, p.channel],
    ["CUB", "ACCOUNT", "999", "DEBIT", 500000, "2026-12-04", "TEST PAYEE", "CIUBH00000000001", "NEFT"],
  );
});

test("a City Union confirmation in a layout no rule knows is shown, not set aside", () => {
  assert.equal(
    kindOf("noreply@cityunionbank.in", "Your Request for Online Fund Transfer is effected successfully .\nAmount\nRs. 900.00\nMode\nSomething new\n"),
    "UNKNOWN",
  );
  assert.equal(kindOf("noreply@cityunionbank.in", "Account Statement for October 2026 is attached. Closing balance Rs. 1,000.00"), "IGNORED");
});

test("unknown formats and other senders", () => {
  assert.equal(kindOf(HDFC, "Rs. 500.00 was debited in a format nobody has seen."), "UNKNOWN");
  assert.equal(kindOf("Canara Bank <canarabank@canarabank.com>", "Make safe & secure UPI payments with Canara ai1pe!"), "IGNORED");
  assert.equal(kindOf("someone@example.com", "Rs.100 debited from your account"), "IGNORED");
});

// ── reply grammar ────────────────────────────────────────────────────────
test("reply parts", () => {
  assert.deepEqual(parseReply("Fuel | Bike full tank"), { kind: "RECORD", title: "Fuel", description: "Bike full tank", members: [] });
  assert.deepEqual(parseReply("skip"), { kind: "SKIP" });
  const lines = parseReply("Groceries\nWeekly veg\nAmma");
  assert.equal(lines.kind, "RECORD");
  assert.equal(lines.kind === "RECORD" && lines.members[0].name, "Amma");
  assert.equal(parseReply("a | b | c | d").kind, "ERROR");
  assert.equal(parseReply("Food | | Ravi, ravi").kind, "ERROR");
});

test("member markers", () => {
  const r = parseReply("Dining | Dinner | me, Ravi owes, Kumar*, Amma 300, Appa 25% owes, Selvi track");
  assert.equal(r.kind, "RECORD");
  if (r.kind !== "RECORD") return;
  const by = Object.fromEntries(r.members.map((m) => [m.name, m]));
  assert.equal(by.me.isMe, true);
  assert.deepEqual([by.Ravi.owes, by.Ravi.amount], [true, null]);
  assert.equal(by.Kumar.owes, true);
  assert.deepEqual([by.Amma.amount, by.Amma.owes], [300, false]);
  assert.deepEqual([by.Appa.percent, by.Appa.owes], [25, true]);
  assert.equal(by.Selvi.owes, false);
});

// ── allocation ───────────────────────────────────────────────────────────
const mem = (name: string, extra: Partial<ReplyMember> = {}): ReplyMember => ({
  name,
  isMe: name === "me",
  amount: null,
  percent: null,
  owes: false,
  ...extra,
});

test("equal split among members only (dialog equal mode)", () => {
  const r = allocateShares(100, [mem("A"), mem("B"), mem("C")]);
  assert.ok("shares" in r);
  assert.deepEqual(r.shares.map((s) => s.amount), [33.33, 33.33, 33.34]);
});

test("me takes an equal share and is not split", () => {
  const r = allocateShares(1000, [mem("me"), mem("Ravi", { owes: true })]);
  assert.ok("shares" in r);
  assert.deepEqual(r.shares.map((s) => s.amount), [500, 500]);
});

test("fixed shares, remainder is mine when nobody is flexible", () => {
  const r = allocateShares(1000, [mem("Ravi", { amount: 300 }), mem("Amma", { percent: 20 })]);
  assert.ok("shares" in r);
  assert.deepEqual(r.shares.map((s) => s.amount), [300, 200]);
});

test("fixed plus flexible", () => {
  const r = allocateShares(1000, [mem("Ravi", { amount: 400 }), mem("me"), mem("Kumar")]);
  assert.ok("shares" in r);
  assert.deepEqual(r.shares.map((s) => s.amount), [400, 300, 300]);
});

test("over-allocation and zero shares are errors", () => {
  assert.ok("error" in allocateShares(100, [mem("Ravi", { amount: 150 })]));
  assert.ok("error" in allocateShares(100, [mem("Ravi", { amount: 100 }), mem("Kumar")]));
});

// ── matching ─────────────────────────────────────────────────────────────
const cats = [
  { id: "1", name: "Fuel", parentName: "Vehicle" },
  { id: "2", name: "Grocery", parentName: "Household" },
  { id: "3", name: "Restaurant", parentName: "Food & Dining" },
  { id: "4", name: "Other", parentName: "Insurance Premium" },
  { id: "5", name: "Other", parentName: "Tax" },
  { id: "6", name: "Medicines / Pharmacy", parentName: "Medical" },
  { id: "7", name: "Food & Dining", parentName: null },
  { id: "8", name: "Cab / Taxi", parentName: "Travel" },
  { id: "9", name: "Takeaway / Delivery", parentName: "Food & Dining" },
];

test("category matching", () => {
  const id = (t: string) => {
    const m = matchCategory(t, cats);
    return m.kind === "MATCH" ? m.category.id : null;
  };
  assert.equal(id("fuel"), "1");
  assert.equal(id("Vehicle › Fuel"), "1");
  assert.equal(id("Vehicle/Fuel"), "1");
  assert.equal(id("groceries"), "2");
  assert.equal(id("restaurants"), "3");
  assert.equal(id("pharmacy"), "6");
  assert.equal(id("medicine"), "6");
  assert.equal(id("Tax other"), "5");
  assert.equal(id("food"), "7");
  assert.equal(id("dining"), "7");
  assert.equal(id("taxi"), "8");
  assert.equal(id("petrol"), "1");
  assert.equal(id("swiggy"), "9");
  const tie = matchCategory("other", cats);
  assert.equal(tie.kind, "NONE");
  assert.equal(tie.kind === "NONE" && tie.suggestions.length, 2);
  const typo = matchCategory("Fule", cats);
  assert.equal(typo.kind === "NONE" && typo.suggestions[0].id, "1");
  const typo2 = matchCategory("Grocerys veg", cats);
  assert.equal(typo2.kind === "NONE" && typo2.suggestions[0]?.id, "2");
  assert.equal(matchCategory("zzzz", cats).kind === "NONE" && (matchCategory("zzzz", cats) as { suggestions: unknown[] }).suggestions.length, 0);
});

test("category guessed from the payee", () => {
  const g = (payee: string | null) => categoryFromPayee(payee, cats)?.id ?? null;
  assert.equal(g("SWIGGY LIMITED"), "9");
  assert.equal(g("Sri Murugan Petrol Bunk"), "1");
  assert.equal(g("UBER INDIA SYSTEMS"), "8");
  // A person's name, or a word that only looks like a category, guesses nothing.
  assert.equal(g("RAVI KUMAR"), null);
  assert.equal(g("Fuelmart Traders"), null);
  assert.equal(g(null), null);
});

test("alert pairs: transfers and reversals", () => {
  const t0 = new Date("2026-11-27T02:10:00Z").getTime();
  const at = (min: number) => new Date(t0 + min * 60_000);
  const a = (id: string, direction: "DEBIT" | "CREDIT", amount: number, accountId: string | null, min: number, cardId: string | null = null): InsightAlert =>
    ({ id, direction, amount, accountId, cardId, counterparty: null, at: at(min) });
  const pairs = findPairs([
    a("out", "DEBIT", 10000, "hdfc", 0),
    a("in", "CREDIT", 10000, "idfc", 1),
    a("fail", "DEBIT", 299, "icici", 0),
    a("back", "CREDIT", 299, "icici", 12),
    a("lonely", "CREDIT", 450, "hdfc", 5),
    a("cardspend", "DEBIT", 450, "hdfc-cc", 0, "card1"),
    a("late", "CREDIT", 777, "idfc", 60 * 72),
    a("early", "DEBIT", 777, "hdfc", 0),
  ]);
  assert.deepEqual(pairs.get("out"), { pairId: "in", kind: "transfer" });
  assert.deepEqual(pairs.get("in"), { pairId: "out", kind: "transfer" });
  assert.deepEqual(pairs.get("fail"), { pairId: "back", kind: "reversal" });
  // A card spend is never half of a transfer; three days apart is too far.
  assert.equal(pairs.get("lonely"), undefined);
  assert.equal(pairs.get("cardspend"), undefined);
  assert.equal(pairs.get("late"), undefined);
  // The closest credit wins when two could fit.
  const two = findPairs([a("d", "DEBIT", 500, "x", 0), a("c1", "CREDIT", 500, "y", 300), a("c2", "CREDIT", 500, "z", 2)]);
  assert.equal(two.get("d")?.pairId, "c2");
});

test("hints from the payee", () => {
  const ctx = { ownNames: nameWords("Silambarasu A"), walletNames: ["Amazon Pay Wallet"].map(walletPhrase) };
  const h = (direction: "DEBIT" | "CREDIT", counterparty: string) => hintFromPayee({ direction, counterparty }, ctx);
  assert.equal(h("DEBIT", "CRED Club"), "card");
  assert.equal(h("DEBIT", "ZERODHA BROKING LTD"), "broker");
  assert.equal(h("CREDIT", "Zerodha Broking"), "broker");
  assert.equal(h("DEBIT", "ICCL"), "invest");
  assert.equal(h("DEBIT", "HDFC LTD EMI"), "loan");
  assert.equal(h("DEBIT", "AIRTEL PREPAID"), "bill");
  assert.equal(h("DEBIT", "AMAZON PAY INDIA"), "wallet");
  assert.equal(h("DEBIT", "SILAMBARASU A"), "transfer");
  assert.equal(h("CREDIT", "SILAMBARASU A"), "transfer");
  // Ordinary shops and people get no hint; "pay" alone is not a wallet.
  assert.equal(h("DEBIT", "SWIGGY LIMITED"), null);
  assert.equal(h("DEBIT", "GOOGLE PAY MERCHANT"), null);
  assert.equal(h("CREDIT", "CRED Club"), null);
});

const contacts = [
  { id: "a", name: "Ravi", relationship: null },
  { id: "b", name: "Ravi Kumar", relationship: "Friend" },
  { id: "c", name: "Lakshmi", relationship: "Amma" },
  { id: "d", name: "Kumar S", relationship: null },
  { id: "e", name: "Kumar T", relationship: null },
];

test("contact matching", () => {
  const r = (t: string) => matchContact(t, contacts);
  assert.deepEqual(r("ravi"), { kind: "MATCH", contact: contacts[0] });
  assert.equal(r("ravi kumar").kind === "MATCH" && r("ravi kumar").kind, "MATCH");
  assert.equal((r("amma") as { contact: { id: string } }).contact.id, "c");
  assert.equal(r("kumar").kind, "AMBIGUOUS");
  assert.equal(r("nobody").kind, "NONE");
});

// ── Mini App launch data ─────────────────────────────────────────────────
function signInitData(token: string, fields: Record<string, string>, signed = Object.keys(fields)) {
  const check = signed
    .sort()
    .map((k) => `${k}=${fields[k]}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

test("Mini App initData verification", () => {
  process.env.TELEGRAM_BOT_TOKEN = "123456:TEST-token";
  const now = String(Math.floor(Date.now() / 1000));
  const fields = { auth_date: now, query_id: "AAE1", user: JSON.stringify({ id: 555000111, first_name: "T" }) };
  assert.deepEqual(verifyInitData(signInitData("123456:TEST-token", fields)), { userId: "555000111" });
  // With a signature field, signed either way
  const withSig = { ...fields, signature: "abc" };
  assert.ok(verifyInitData(signInitData("123456:TEST-token", withSig)));
  assert.ok(verifyInitData(signInitData("123456:TEST-token", withSig, Object.keys(fields))));
  // Wrong token, tampered user, stale
  assert.equal(verifyInitData(signInitData("999:other", fields)), null);
  const good = new URLSearchParams(signInitData("123456:TEST-token", fields));
  good.set("user", JSON.stringify({ id: 1, first_name: "X" }));
  assert.equal(verifyInitData(good.toString()), null);
  const stale = { ...fields, auth_date: String(Number(now) - 3 * 86400) };
  assert.equal(verifyInitData(signInitData("123456:TEST-token", stale)), null);
  assert.equal(verifyInitData(""), null);
  delete process.env.TELEGRAM_BOT_TOKEN;
});

test("contact read off the payee", () => {
  const people = [
    { id: "1", name: "Ramesh Kumar" },
    { id: "2", name: "Ramesh" },
    { id: "3", name: "Priya" },
    { id: "4", name: "Anu" },
    { id: "5", name: "Murugan S" },
    { id: "6", name: "Murugan K" },
  ];
  assert.equal(contactFromPayee("RAMESH KUMAR S", people)?.id, "1"); // the fuller name wins
  assert.equal(contactFromPayee("Mr RAMESH", people)?.id, "2");
  assert.equal(contactFromPayee("priya.v@okaxis", people)?.id, "3");
  assert.equal(contactFromPayee("ANU STORES", people), null); // under four letters
  assert.equal(contactFromPayee("SRI MURUGAN PETROL BUNK", people), null); // two Murugans
  assert.equal(contactFromPayee("****9663@cub", people), null); // masked
  assert.equal(contactFromPayee(null, people), null);
  assert.equal(contactFromPayee("SWIGGY LIMITED", people), null);
});

test("which account a card's money moves through", () => {
  assert.equal(cardPostingAccount({ kind: "CREDIT", accountId: "cc", parentAccountId: null }), "cc");
  assert.equal(cardPostingAccount({ kind: "DEBIT", accountId: null, parentAccountId: "bank" }), "bank");
  assert.equal(cardPostingAccount({ kind: "DEBIT", accountId: "own", parentAccountId: "bank" }), "own");
  assert.equal(cardPostingAccount({ kind: "DEBIT", accountId: null, parentAccountId: null }), null);
  assert.equal(cardPostingAccount({ kind: "CREDIT", accountId: null, parentAccountId: "bank" }), null);
});

test("Coin allotment reports and the other investment emails", () => {
  const coin = (body: string, date = "06-10-2026") =>
    parseInvestEmail({
      sender: "Coin by Zerodha <noreply-coin@qmailer.zerodha.net>",
      subject: `Coin by Zerodha - Allotment report - ${date}`,
      body,
    });
  const one = coin(`Hi Asha (AB1234),
Here are your latest mutual fund updates.
Allotment success
Fund
Amount
PARAG PARIKH FLEXI CAP FUND - DIRECT PLAN GROWTH
Folio no.: 11112222, NAV: ₹88.76 Stamp Duty: ₹0.1
₹1,999.90
22.531 units
Best, Team Zerodha`);
  assert.equal(one?.kind, "MF_BUY");
  if (one?.kind !== "MF_BUY") return;
  assert.equal(one.occurredOn, "2026-10-06");
  assert.deepEqual(one.funds, [
    { fund: "PARAG PARIKH FLEXI CAP FUND - DIRECT PLAN GROWTH", folio: "11112222", nav: 88.76, units: 22.531, invested: 1999.9, stampDuty: 0.1, total: 2000 },
  ]);
  // Two funds in one report; a folio with a slash.
  const two = coin(`Allotment success Fund Amount
ICICI PRUDENTIAL MULTI-ASSET FUND - DIRECT PLAN - GROWTH Folio no.: 3333/61, NAV: ₹908.5 Stamp Duty: ₹0.25 ₹4999.75 5.503 units
HDFC FLEXI CAP FUND-DIRECT PLAN-GROWTH OPTION Folio no.: 4444/14, NAV: ₹2300.26 Stamp Duty: ₹0.05 ₹999.95 0.435 units
Best, Team Zerodha`, "05-08-2026");
  assert.equal(two?.kind === "MF_BUY" && two.funds.length, 2);
  if (two?.kind === "MF_BUY") {
    assert.equal(two.funds[0].total, 5000);
    assert.equal(two.funds[1].fund, "HDFC FLEXI CAP FUND-DIRECT PLAN-GROWTH OPTION");
    assert.equal(two.funds[1].total, 1000);
  }
  // Everything else from these senders is set aside, with a reason.
  const ignored = (sender: string, subject: string, body = "") => {
    const p = parseInvestEmail({ sender, subject, body });
    assert.equal(p?.kind, "IGNORED", subject);
    return p?.kind === "IGNORED" ? p.reason : "";
  };
  assert.match(ignored("noreply-cashier@mailer.zerodha.com", "₹2,800.00 added to your Zerodha account"), /bank alert/);
  assert.match(ignored("noreply-coin@qmailer.zerodha.net", "Coin by Zerodha — Updates — 02-09-2026", "SIP mandate order"), /nothing moved/);
  assert.match(ignored("no-reply-contract-notes@reportsmailer.zerodha.net", "Combined Equity Contract Note for AB1234"), /PAN/);
  assert.match(ignored("services@cdslindia.co.in", "Transactions In Your Demat Account"), /Demat/);
  assert.match(ignored("nse-direct@nse.co.in", "Trades executed at NSE"), /contract note/);
  assert.match(ignored("enq_h@camsonline.com", "Monthly Portfolio of Schemes"), /Fund house/);
  // A bank email isn't an investment email.
  assert.equal(parseInvestEmail({ sender: "alerts@hdfcbank.bank.in", subject: "Alert", body: "" }), null);
});

test("an allotted fund finds its holding", () => {
  const holdings = [
    { id: "a", name: "ICICI Prudential Multi-Asset Fund - Direct Plan - Growth", folio: null },
    { id: "b", name: "HDFC Flexi Cap Fund - Growth Plan", folio: null },
    { id: "c", name: "Axis Bluechip Fund - Regular Plan - Growth", folio: "9999" },
  ];
  const fund = (name: string, folio: string | null = null) =>
    ({ fund: name, folio, nav: 1, units: 1, invested: 1, stampDuty: 0, total: 1 });
  assert.equal(pickHolding(fund("ICICI PRUDENTIAL MULTI-ASSET FUND - DIRECT PLAN - GROWTH"), holdings)?.id, "a");
  assert.equal(pickHolding(fund("HDFC FLEXI CAP FUND-DIRECT PLAN-GROWTH OPTION"), holdings)?.id, "b");
  assert.equal(pickHolding(fund("PARAG PARIKH FLEXI CAP FUND - DIRECT PLAN GROWTH"), holdings), null);
  // A Direct plan is never a Regular holding, a Growth never an IDCW…
  assert.equal(pickHolding(fund("AXIS BLUECHIP FUND - DIRECT PLAN - GROWTH"), holdings), null);
  assert.equal(fundFit("Axis Bluechip Fund - Growth", "AXIS BLUECHIP FUND - IDCW"), null);
  // …unless the folio says so.
  assert.equal(pickHolding(fund("AXIS BLUECHIP FUND - DIRECT PLAN - GROWTH", "9999"), holdings)?.id, "c");
});

console.log(`✓ ${passed} bank-alert checks passed`);
