/**
 * Bank alert email parser. Pure: no DB, no network — runs the same in the
 * ingest route and in `scripts/test-bank-alert-parser.ts`.
 *
 * Every rule below was written against a real alert format. Formats drift,
 * so anything that looks like money moved but matches no rule comes back as
 * UNKNOWN (and is surfaced to the user) rather than being guessed at.
 */

export type BankCode = "HDFC" | "ICICI" | "IDFC" | "CANARA" | "RBL" | "CUB";

/** What the money moved through, as far as the email tells us. */
export type Instrument = "ACCOUNT" | "DEBIT_CARD" | "CREDIT_CARD" | "CARD";

export type Channel = "UPI" | "CARD" | "ATM" | "NEFT" | "IMPS" | "RTGS" | "NETBANKING";

export type ParsedTransaction = {
  kind: "TRANSACTION";
  bank: BankCode;
  instrument: Instrument;
  /** Trailing digits the bank shows (2–4 of them), or null when it shows none. */
  last4: string | null;
  direction: "DEBIT" | "CREDIT";
  amount: number;
  /** Calendar date in IST, YYYY-MM-DD, when the body states one. */
  occurredOn: string | null;
  counterparty: string | null;
  reference: string | null;
  channel: Channel | null;
  /** A merchant reversal / refund credited back to a card. */
  isRefund?: boolean;
  /** The sentence the rule matched — kept for the alert record. */
  excerpt: string;
};

export type ParsedIgnored = { kind: "IGNORED"; bank: BankCode | null; reason: string };
export type ParsedUnknown = { kind: "UNKNOWN"; bank: BankCode | null; reason: string };
export type ParsedAlert = ParsedTransaction | ParsedIgnored | ParsedUnknown;

export type AlertEmail = {
  sender: string;
  subject: string;
  body: string;
  /** ISO timestamp the mail arrived — fallback for the date. */
  receivedAt: string;
};

const BANK_DOMAINS: Array<[RegExp, BankCode]> = [
  [/hdfcbank\.(bank\.in|net|com)$/, "HDFC"],
  [/icici\.bank\.in$|icicibank\.com$/, "ICICI"],
  [/idfcfirstbank\.com$|idfcfirst\.bank\.in$/, "IDFC"],
  [/canarabank\.(com|in|bank\.in)$/, "CANARA"],
  [/rbl\.bank\.in$|rblbank\.com$/, "RBL"],
  [/cityunionbank\.(in|com)$/, "CUB"],
];

export const BANK_LABEL: Record<BankCode, string> = {
  HDFC: "HDFC",
  ICICI: "ICICI",
  IDFC: "IDFC FIRST",
  CANARA: "Canara",
  RBL: "RBL",
  CUB: "City Union",
};

export function bankFromSender(sender: string): BankCode | null {
  const m = sender.toLowerCase().match(/<([^>]+)>/);
  const addr = (m ? m[1] : sender.toLowerCase()).trim();
  const host = addr.slice(addr.lastIndexOf("@") + 1);
  for (const [re, code] of BANK_DOMAINS) if (re.test(host)) return code;
  return null;
}

/** Collapse the plain-text rendering Mail hands us into one line. */
export function normalizeBody(body: string): string {
  return body
    .replace(/[￼​ ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseAmount(raw: string): number {
  const n = Number(raw.replace(/[,\s]/g, "").replace(/\.$/, ""));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function ymd(y: number, m: number, d: number): string | null {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Parse the date formats these banks use: 25-11-26, 18/11/26, 21-11-2026,
 * 05/11/2026, "22 Nov, 2026", "Nov 10, 2026", "15-Nov-2026". All are
 * day-first; the banks are Indian. A four-digit year in front (2026-12-04)
 * is the one year-first form.
 */
export function parseBankDate(raw: string): string | null {
  const s = raw.trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return ymd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) return ymd(Number(m[3]), Number(m[2]), Number(m[1]));
  m = s.match(/^(\d{1,2})[-\s]([A-Za-z]{3})[a-z]*[-,\s]+(\d{4})$/);
  if (m && MONTHS[m[2].toLowerCase()]) return ymd(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1]));
  m = s.match(/^([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m && MONTHS[m[1].toLowerCase()]) return ymd(Number(m[3]), MONTHS[m[1].toLowerCase()], Number(m[2]));
  return null;
}

/** IST calendar date of an ISO timestamp. */
export function istDate(iso: string): string {
  const t = new Date(iso).getTime() + 330 * 60_000;
  return new Date(t).toISOString().slice(0, 10);
}

const AMT = String.raw`(?:Rs\.?|INR|₹)\s?([\d,]+(?:\.\d{1,2})?)`;

type Rule = {
  bank: BankCode;
  re: RegExp;
  build: (m: RegExpMatchArray, text: string) => Omit<ParsedTransaction, "kind" | "bank" | "excerpt">;
};

function after(text: string, re: RegExp): string | null {
  const m = text.match(re);
  return m ? m[1].trim() : null;
}

function cleanParty(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = s.replace(/\s+/g, " ").replace(/[.,;]+$/, "").trim();
  return t.length ? t.slice(0, 120) : null;
}

const RULES: Rule[] = [
  // ── HDFC ────────────────────────────────────────────────────────────
  {
    // "Rs.420.00 has been debited from your RuPay Credit Card (ending 4881)
    //  Paid to ****9663@cub Date: 25-11-26 UPI Transaction Reference Number: 1813…"
    bank: "HDFC",
    re: new RegExp(`${AMT} has been (debited from|credited to) your RuPay Credit Card \\(ending (\\d{2,4})\\)`, "i"),
    build: (m, text) => ({
      instrument: "CREDIT_CARD",
      last4: m[3],
      direction: /debited/i.test(m[2]) ? "DEBIT" : "CREDIT",
      amount: parseAmount(m[1]),
      occurredOn: parseBankDate(after(text, /Date:\s*([\d-/]+)/i) ?? ""),
      counterparty: cleanParty(after(text, /(?:Paid to|Received from)\s+(\S+)/i)),
      reference: after(text, /Reference Number:\s*(\d+)/i),
      channel: "UPI",
    }),
  },
  {
    // "Rs.2800.00 is debited from your account ending 8697 towards VPA
    //  *****club@axisb (CRED Club) on 01-11-26."
    bank: "HDFC",
    re: new RegExp(
      `${AMT} is (debited from|credited to) your (?:HDFC Bank )?account ending (?:in )?X*(\\d{2,4}) (?:towards|by|from) VPA (\\S+)(?: \\(([^)]*)\\))? on ([\\d-/]+)`,
      "i",
    ),
    build: (m, text) => ({
      instrument: "ACCOUNT",
      last4: m[3],
      direction: /debited/i.test(m[2]) ? "DEBIT" : "CREDIT",
      amount: parseAmount(m[1]),
      occurredOn: parseBankDate(m[6]),
      counterparty: cleanParty(m[5] || m[4]),
      reference: after(text, /reference number is\s*(\d+)/i) ?? after(text, /Reference No\.?:?\s*(\d+)/i),
      channel: "UPI",
    }),
  },
  {
    // "Rs.16500.00 has been successfully credited to your HDFC Bank account
    //  ending in 8697. … a. Date: 21-11-26 b. Sender: Mr X (VPA: …) c. UPI Reference No.: 6325…"
    bank: "HDFC",
    re: new RegExp(`${AMT} has been successfully (credited to|debited from) your HDFC Bank account ending in X*(\\d{2,4})`, "i"),
    build: (m, text) => ({
      instrument: "ACCOUNT",
      last4: m[3],
      direction: /credited/i.test(m[2]) ? "CREDIT" : "DEBIT",
      amount: parseAmount(m[1]),
      occurredOn: parseBankDate(after(text, /Date:\s*([\d-/]+)/i) ?? ""),
      counterparty: cleanParty(
        after(text, /(?:Sender|Receiver|Beneficiary|Payee):\s*(.+?)(?:\s*\(VPA|\s+[a-z]\.\s|\s+UPI Reference|$)/i),
      ),
      reference: after(text, /Reference No\.?:?\s*(\d+)/i),
      channel: /UPI|VPA/i.test(text) ? "UPI" : null,
    }),
  },
  {
    // "…HDFC Bank Debit Card ending 2412 for ATM withdrawal for Rs 6500.00 in
    //  DINDIGUL at THALAIYUTHU II on 21-11-2026 17:42:57."
    bank: "HDFC",
    re: new RegExp(`HDFC Bank Debit Card ending (\\d{2,4}) for ATM withdrawal for ${AMT} in (.+?) at (.+?) on ([\\d-/]+)`, "i"),
    build: (m) => ({
      instrument: "DEBIT_CARD",
      last4: m[1],
      direction: "DEBIT",
      amount: parseAmount(m[2]),
      occurredOn: parseBankDate(m[5]),
      counterparty: cleanParty(`ATM · ${m[4]}, ${m[3]}`),
      reference: null,
      channel: "ATM",
    }),
  },
  {
    // "Thank you for using your HDFC Bank Debit Card ending 2412 for Rs 450.00
    //  at MERCHANT on 21-11-2026 17:42:57." (POS / online on a debit card)
    bank: "HDFC",
    re: new RegExp(`HDFC Bank Debit Card ending (\\d{2,4}) for ${AMT} at (.+?) on ([\\d-/]+)`, "i"),
    build: (m) => ({
      instrument: "DEBIT_CARD",
      last4: m[1],
      direction: "DEBIT",
      amount: parseAmount(m[2]),
      occurredOn: parseBankDate(m[4]),
      counterparty: cleanParty(m[3]),
      reference: null,
      channel: "CARD",
    }),
  },
  {
    // "Rs. 50,000.00 has been deducted from your HDFC Bank account ending in
    //  XX8697 for a transfer to payee Vanitha via NEFT using HDFC Bank Online Banking."
    bank: "HDFC",
    re: new RegExp(
      `${AMT} has been deducted from your (?:HDFC Bank account|Account No\\.?) ending in X*(\\d{2,4}) for a transfer to payee (.+?)(?: via (NEFT|IMPS|RTGS|UPI))?(?: using| via) HDFC Bank`,
      "i",
    ),
    build: (m) => ({
      instrument: "ACCOUNT",
      last4: m[2],
      direction: "DEBIT",
      amount: parseAmount(m[1]),
      occurredOn: null,
      counterparty: cleanParty(m[3]),
      reference: null,
      channel: (m[4]?.toUpperCase() as Channel | undefined) ?? "NETBANKING",
    }),
  },
  {
    // "Rs. 217.00 has been debited from your HDFC Bank Credit Card ending 3458
    //  towards PYU*Fashnear Technolog on 22 Nov, 2026 at 20:20:05."
    bank: "HDFC",
    re: new RegExp(
      `${AMT} has been (debited from|credited to) your HDFC Bank (Credit|Debit) Card ending (\\d{2,4}) (?:towards|from|by) (.+?) on (\\d{1,2} [A-Za-z]{3},? \\d{4}|[\\d-/]+)`,
      "i",
    ),
    build: (m) => ({
      instrument: /credit/i.test(m[3]) ? "CREDIT_CARD" : "DEBIT_CARD",
      last4: m[4],
      direction: /debited/i.test(m[2]) ? "DEBIT" : "CREDIT",
      amount: parseAmount(m[1]),
      occurredOn: parseBankDate(m[6]),
      counterparty: cleanParty(m[5]),
      reference: null,
      channel: "CARD",
    }),
  },
  {
    // "Thank you for using your HDFC Bank Card XX3458 for Rs. 89.0 at YOUTUBE
    //  on 14-11-2026 19:52:28." (card charge without OTP — e-mandates)
    bank: "HDFC",
    re: new RegExp(`HDFC Bank Card XX(\\d{2,4}) for ${AMT} at (.+?) on ([\\d-/]+)`, "i"),
    build: (m) => ({
      instrument: "CARD",
      last4: m[1],
      direction: "DEBIT",
      amount: parseAmount(m[2]),
      occurredOn: parseBankDate(m[4]),
      counterparty: cleanParty(m[3]),
      reference: null,
      channel: "CARD",
    }),
  },

  {
    // "A transaction reversal of Rs. 943.95 has been initiated to your HDFC
    //  Bank Credit Card ending 3458 From Merchant: PAY*REDBUS Date Time: 27 Sep, 2026 at …"
    bank: "HDFC",
    re: new RegExp(
      `(?:transaction reversal|refund) of ${AMT} has been (?:initiated|processed|credited) to your HDFC Bank Credit Card ending (\\d{2,4})(?: From Merchant: (.+?) Date(?: Time)?: (\\d{1,2} [A-Za-z]{3},? \\d{4}|[\\d-/]+))?`,
      "i",
    ),
    build: (m) => ({
      instrument: "CREDIT_CARD",
      last4: m[2],
      direction: "CREDIT",
      amount: parseAmount(m[1]),
      occurredOn: m[4] ? parseBankDate(m[4]) : null,
      counterparty: cleanParty(m[3]),
      reference: null,
      channel: "CARD",
      isRefund: true,
    }),
  },
  {
    // "INR 1,00,000.00 has been debited from your account ending xxxxxxxxxx8697
    //  on 04-12-26 and credited to the account ending xxxxxxxxxx3338 via IMPS.
    //  IMPS Reference No: 4338… Available Balance: …"
    bank: "HDFC",
    re: new RegExp(
      `${AMT} has been (debited from|credited to) your account ending X*(\\d{2,4}) on ([\\d-/]+)(?: and (?:credited to|debited from) the account ending X*(\\d{2,4}))? via (IMPS|NEFT|RTGS|UPI)`,
      "i",
    ),
    build: (m, text) => ({
      instrument: "ACCOUNT",
      last4: m[3],
      direction: /debited/i.test(m[2]) ? "DEBIT" : "CREDIT",
      amount: parseAmount(m[1]),
      occurredOn: parseBankDate(m[4]),
      counterparty: m[5] ? `A/c ending ${m[5]}` : null,
      reference: after(text, /Reference No\.?:?\s*(\d+)/i),
      channel: m[6].toUpperCase() as Channel,
    }),
  },

  // ── ICICI ───────────────────────────────────────────────────────────
  {
    // "Your ICICI Bank Credit Card XX6008 has been used for a transaction of
    //  INR 943.00 on Nov 10, 2026 at 03:16:05. Info: AMAZON RECHARGE CYBS."
    bank: "ICICI",
    re: new RegExp(
      `ICICI Bank (Credit|Debit) Card XX(\\d{2,4}) has been used for a transaction of ${AMT} on ([A-Za-z]{3} \\d{1,2},? \\d{4})(?: at [\\d:]+)?\\.?(?: Info: (.+?)\\.(?:\\s|$))?`,
      "i",
    ),
    build: (m) => ({
      instrument: /credit/i.test(m[1]) ? "CREDIT_CARD" : "DEBIT_CARD",
      last4: m[2],
      direction: "DEBIT",
      amount: parseAmount(m[3]),
      occurredOn: parseBankDate(m[4]),
      counterparty: cleanParty(m[5]),
      reference: null,
      channel: "CARD",
    }),
  },
  {
    // "ICICI Bank Account XX123 is debited with INR 500.00 on 10-Nov-26. Info: UPI/…"
    bank: "ICICI",
    re: new RegExp(`ICICI Bank Account XX(\\d{2,4}) (?:is|has been) (debited|credited) with ${AMT} on ([\\w-/ ,]+?)\\.(?: Info:? (.+?)\\.(?:\\s|$))?`, "i"),
    build: (m) => ({
      instrument: "ACCOUNT",
      last4: m[1],
      direction: /debited/i.test(m[2]) ? "DEBIT" : "CREDIT",
      amount: parseAmount(m[3]),
      occurredOn: parseBankDate(m[4]),
      counterparty: cleanParty(m[5]),
      reference: null,
      channel: /UPI/i.test(m[5] ?? "") ? "UPI" : null,
    }),
  },

  // ── IDFC FIRST ──────────────────────────────────────────────────────
  {
    // "You have withdrawn INR 5,000.00 from ATM CUB01396 with Trnx ID/RRN 6309…
    //  using IDFC FIRST Bank debit card on 05/11/2026."
    bank: "IDFC",
    re: new RegExp(`withdrawn ${AMT} from ATM (\\S+)(?: with Trnx ID/RRN (\\d+))? using IDFC FIRST Bank debit card(?: ending (?:with )?X*(\\d{2,4}))? on ([\\d/-]+)`, "i"),
    build: (m) => ({
      instrument: "DEBIT_CARD",
      last4: m[4] ?? null,
      direction: "DEBIT",
      amount: parseAmount(m[1]),
      occurredOn: parseBankDate(m[5]),
      counterparty: cleanParty(`ATM · ${m[2]}`),
      reference: m[3] ?? null,
      channel: "ATM",
    }),
  },
  {
    // "Your A/C XXXXXXX8250 has been debited by INR 15,000.00 on 20/10/2026 14:52."
    bank: "IDFC",
    re: new RegExp(`A/C X*(\\d{2,4}) (?:has been|is) (debited|credited) (?:by|with) ${AMT} on ([\\d/-]+)`, "i"),
    build: (m, text) => ({
      instrument: "ACCOUNT",
      last4: m[1],
      direction: /debited/i.test(m[2]) ? "DEBIT" : "CREDIT",
      amount: parseAmount(m[3]),
      occurredOn: parseBankDate(m[4]),
      // These alerts name no counterparty (only the new balance follows).
      counterparty: null,
      reference: after(text, /(?:RRN|Ref(?:erence)? No\.?)[:\s]*(\d{6,})/i),
      channel: /UPI/i.test(text) ? "UPI" : /IMPS/i.test(text) ? "IMPS" : /NEFT/i.test(text) ? "NEFT" : null,
    }),
  },

  // ── Canara ──────────────────────────────────────────────────────────
  {
    // "An amount of INR 2,800.00 has been DEBITED on 18/11/26 from your account
    //  XXX572 to ZERODHA BROK with UPI Ref No.:1302…"
    bank: "CANARA",
    re: new RegExp(
      `An amount of ${AMT} has been (DEBITED|CREDITED) on ([\\d/-]+) (?:from|to) your account X*(\\d{2,4}) (?:to|from|by) (.+?) with (UPI|IMPS|NEFT|Mobile Banking|MB) Ref No\\.?:?\\s*(\\d+)`,
      "i",
    ),
    build: (m) => ({
      instrument: "ACCOUNT",
      last4: m[4],
      direction: /DEBITED/i.test(m[2]) ? "DEBIT" : "CREDIT",
      amount: parseAmount(m[1]),
      occurredOn: parseBankDate(m[3]),
      counterparty: cleanParty(m[5]),
      reference: m[7],
      channel: /UPI|IMPS|NEFT/i.test(m[6]) ? (m[6].toUpperCase() as Channel) : "NETBANKING",
    }),
  },
  {
    // "An amount of INR 5,000.00 has been credited to XXX572 on 01/11/2026
    //  towards NEFT by Sender SILAMBARASU A, IFSC HDFC0000001, …"
    bank: "CANARA",
    re: new RegExp(
      `An amount of ${AMT} has been (credited to|debited from) X*(\\d{2,4}) on ([\\d/-]+) towards (NEFT|RTGS|IMPS)(?: by (?:Sender|Beneficiary) (.+?),)?`,
      "i",
    ),
    build: (m, text) => ({
      instrument: "ACCOUNT",
      last4: m[3],
      direction: /credited/i.test(m[2]) ? "CREDIT" : "DEBIT",
      amount: parseAmount(m[1]),
      occurredOn: parseBankDate(m[4]),
      counterparty: cleanParty(m[6]),
      reference: after(text, /UTR\s*([A-Z0-9]+)/),
      channel: m[5].toUpperCase() as Channel,
    }),
  },

  // ── RBL ─────────────────────────────────────────────────────────────
  {
    // "INR1,179.59 spent at ARUL MURUGAN FUELS on RBL Bank credit card (7169)
    //  on 22-11-2026.AVL limit- …"
    bank: "RBL",
    re: new RegExp(`${AMT} spent at (.+?) on RBL Bank credit card \\((\\d{2,4})\\) on ([\\d/-]+)`, "i"),
    build: (m) => ({
      instrument: "CREDIT_CARD",
      last4: m[3],
      direction: "DEBIT",
      amount: parseAmount(m[1]),
      occurredOn: parseBankDate(m[4]),
      counterparty: cleanParty(m[2]),
      reference: null,
      channel: "CARD",
    }),
  },

  // ── City Union ──────────────────────────────────────────────────────
  {
    // "From Account Number SB-500101011323XXX of NAME To Account Number
    //  0580…XXX of Mr. X Amount Rs. 1300.00 Reference No. 3164… Remarks null Date 03/11/2026"
    // A transfer made without a remark says "Remarks null" or leaves the
    // value out altogether ("… Reference No. 6408… Remarks Date 25/12/2026").
    bank: "CUB",
    re: new RegExp(
      `From Account Number \\S*?(\\d{2,4})X* of .+? To Account Number \\S+ of (.+?) Amount ${AMT} Reference No\\.? (\\S+)(?: Remarks(?: (.+?))?)? Date ([\\d/-]+)`,
      "i",
    ),
    build: (m) => ({
      instrument: "ACCOUNT",
      last4: m[1],
      direction: "DEBIT",
      amount: parseAmount(m[3]),
      occurredOn: parseBankDate(m[6]),
      counterparty: cleanParty(
        m[5] && m[5].toLowerCase() !== "null" ? `${m[2]} · ${m[5]}` : m[2],
      ),
      reference: m[4],
      channel: "NETBANKING",
    }),
  },
  {
    // "Your Request for NEFT Payment is effected successfully . Beneficiary
    //  Details : Name X Account Number XXXX790 Bank Name HDFC BANK Branch Name …
    //  Transaction Details : From Account Number XXXX338 Amount Rs. 500000.00
    //  Commission Rs. 0.00 GST Charges Rs. 0.00 UTR No CIUB… Date and Time 2026-12-04"
    bank: "CUB",
    re: new RegExp(
      `Request for (NEFT|RTGS|IMPS) Payment is effected successfully .*?Beneficiary Details : Name (.+?) Account Number \\S+ .*?From Account Number X*(\\d{2,4}) Amount ${AMT}`,
      "i",
    ),
    build: (m, text) => ({
      instrument: "ACCOUNT",
      last4: m[3],
      direction: "DEBIT",
      amount: parseAmount(m[4]),
      occurredOn: parseBankDate(after(text, /Date and Time\s*([\d/-]+)/i) ?? ""),
      counterparty: cleanParty(m[2]),
      reference: after(text, /UTR No\.?:?\s*([A-Z0-9]+)/i),
      channel: m[1].toUpperCase() as Channel,
    }),
  },
];

/**
 * Formats that report money but must not become a transaction, each for a
 * reason: they announce a future charge, confirm a charge another alert
 * already reported, or are the receiving leg of a card bill payment that
 * the paying bank account's alert already covers.
 */
const IGNORE_RULES: Array<{ re: RegExp; reason: string }> = [
  { re: /upcoming E-mandate|Upcoming payment notification/i, reason: "Upcoming auto-pay notice" },
  { re: /set up through E-mandate.*has been successfully paid/i, reason: "E-mandate confirmation (the card charge alert covers it)" },
  { re: /successfully processed your payment of .* Standing Instruction/i, reason: "Standing-instruction confirmation (the card charge alert covers it)" },
  { re: /received payment of .* on your ICICI Bank Credit Card/i, reason: "Card bill payment received" },
  { re: /payment of Rs\.? ?[\d,.]+ has been received towards your RBL Bank Credit Card/i, reason: "Card bill payment received" },
  { re: /payment (?:of .* )?(?:has been )?received (?:on|towards) your .*Credit Card/i, reason: "Card bill payment received" },
  { re: /Declined Transaction|transaction (?:was|has been) declined/i, reason: "Declined transaction" },
  { re: /\bOTP\b.*(?:has been sent|is \d{4,8})/i, reason: "OTP message" },
];

const MONEY_HINT = /(?:Rs\.?|INR|₹)\s?[\d,]+(?:\.\d+)?/i;
// City Union words its confirmations "Fund Transfer is effected successfully",
// with none of the usual verbs — without "effected" a changed layout of
// those was set aside as "not a transaction" instead of being shown.
const MOVE_HINT = /\b(debited|credited|spent|withdrawn|deducted|paid|used for a transaction|effected)\b/i;

export function parseAlert(email: AlertEmail): ParsedAlert {
  const bank = bankFromSender(email.sender);
  const text = normalizeBody(email.body);
  const haystack = `${email.subject} ${text}`;

  for (const rule of IGNORE_RULES) {
    if (rule.re.test(haystack)) return { kind: "IGNORED", bank, reason: rule.reason };
  }
  if (!bank) return { kind: "IGNORED", bank, reason: "Not from a supported bank" };

  for (const rule of RULES) {
    if (rule.bank !== bank) continue;
    const m = text.match(rule.re);
    if (!m) continue;
    const built = rule.build(m, text);
    if (!Number.isFinite(built.amount) || built.amount <= 0) continue;
    const start = Math.max(0, (m.index ?? 0) - 40);
    return {
      kind: "TRANSACTION",
      bank,
      ...built,
      occurredOn: built.occurredOn ?? istDate(email.receivedAt),
      excerpt: text.slice(start, (m.index ?? 0) + m[0].length + 160).trim(),
    };
  }

  if (MONEY_HINT.test(text) && MOVE_HINT.test(text)) {
    return { kind: "UNKNOWN", bank, reason: "Looks like a transaction but no rule matched" };
  }
  return { kind: "IGNORED", bank, reason: "Not a transaction alert" };
}

/** Stable key a source mapping is stored under, e.g. "HDFC|CREDIT_CARD|4881". */
export function sourceKeyOf(p: Pick<ParsedTransaction, "bank" | "instrument" | "last4">): string {
  return `${p.bank}|${p.instrument}|${p.last4 ?? ""}`;
}

/** Brokers, depositories and fund registrars whose emails are read too (parse-invest.ts). */
const OTHER_SENDER_LABEL: Record<string, string> = {
  ZERODHA: "Zerodha",
  CDSL: "CDSL",
  NSE: "NSE",
  BSE: "BSE",
  CAMS: "CAMS",
  KFINTECH: "KFintech",
};

/** "HDFC", "Zerodha" — whoever sent an alert, by its stored code. */
export function senderLabel(code: string): string {
  return (BANK_LABEL as Record<string, string>)[code] ?? OTHER_SENDER_LABEL[code] ?? code;
}

export function describeSource(p: { bank: string; instrument: string | null; last4: string | null }): string {
  // A Coin mutual fund allotment, read from Zerodha's email.
  if (p.instrument === "MF") return `${senderLabel(p.bank)} Coin`;
  const what =
    p.instrument === "ACCOUNT"
      ? "A/c"
      : p.instrument === "CREDIT_CARD"
        ? "Credit Card"
        : p.instrument === "DEBIT_CARD"
          ? "Debit Card"
          : "Card";
  return `${senderLabel(p.bank)} ${what}${p.last4 ? ` ••${p.last4}` : ""}`;
}
