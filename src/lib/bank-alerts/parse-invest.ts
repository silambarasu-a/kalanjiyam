/**
 * Investment emails — Zerodha (Coin mutual funds, Kite), the depositories
 * (CDSL), the exchanges (NSE, BSE) and the fund registrars (CAMS, KFintech).
 *
 * Only a Coin "Allotment report" turns into something to record: one
 * purchase per fund it lists, with the units, NAV, stamp duty and folio.
 * Everything else these senders mail is either the same money seen from
 * another side (a deposit the bank alert already shows, a CDSL credit the
 * allotment already shows) or a notice, so it's set aside with a reason.
 */
import { normalizeBody, parseAmount } from "./parse";

export type InvestSender = "ZERODHA" | "CDSL" | "NSE" | "BSE" | "CAMS" | "KFINTECH";

const SENDER_DOMAINS: Array<[RegExp, InvestSender]> = [
  [/(^|\.)zerodha\.(net|com)$/, "ZERODHA"],
  [/(^|\.)cdslindia\.(co\.in|com)$|(^|\.)cdslstatement\.com$/, "CDSL"],
  [/(^|\.)nse\.co\.in$|(^|\.)nseindia\.com$/, "NSE"],
  [/(^|\.)bseindia\.(in|com)$/, "BSE"],
  [/(^|\.)camsonline\.com$/, "CAMS"],
  [/(^|\.)kfintech\.com$|(^|\.)karvy\.com$/, "KFINTECH"],
];

/** The mail-agent sender domains for these emails. */
export const INVEST_SENDER_DOMAINS = [
  "zerodha.net",
  "zerodha.com",
  "cdslindia.co.in",
  "cdslstatement.com",
  "nse.co.in",
  "bseindia.in",
  "camsonline.com",
  "kfintech.com",
];

export function investSenderOf(sender: string): InvestSender | null {
  const m = sender.toLowerCase().match(/<([^>]+)>/);
  const addr = (m ? m[1] : sender.toLowerCase()).trim();
  const host = addr.slice(addr.lastIndexOf("@") + 1);
  for (const [re, code] of SENDER_DOMAINS) if (re.test(host)) return code;
  return null;
}

/** One fund's units from a Coin allotment. */
export type FundAllotment = {
  /** As Coin prints it, e.g. "PARAG PARIKH FLEXI CAP FUND - DIRECT PLAN GROWTH". */
  fund: string;
  folio: string | null;
  nav: number;
  units: number;
  /** Rupees that went into units. */
  invested: number;
  stampDuty: number;
  /** What left the bank: invested + stamp duty. */
  total: number;
};

export type ParsedInvest =
  | { kind: "MF_BUY"; sender: InvestSender; occurredOn: string | null; funds: FundAllotment[]; excerpt: string }
  | { kind: "IGNORED"; sender: InvestSender; reason: string };

type Notice = { re: RegExp; reason: string };

const ZERODHA_NOTICES: Notice[] = [
  { re: /added to your Zerodha account|has been deposited to Zerodha/i, reason: "Zerodha deposit — the bank alert for the same money covers it" },
  { re: /debited for your US stocks deposit/i, reason: "US stocks deposit notice — the deposit email follows" },
  { re: /contract note/i, reason: "Contract note — read on your Mac once your PAN is set up" },
  { re: /withdraw|payout/i, reason: "Zerodha payout — the bank alert for the same money covers it" },
  { re: /Coin by Zerodha\s*[—–-]+\s*Updates|SIP (stepup|mandate order)|Order (placed|rejected)/i, reason: "Coin notice — nothing moved yet" },
  { re: /statement|margin|ledger|holding/i, reason: "Zerodha statement" },
];

const OTHER_REASON: Record<Exclude<InvestSender, "ZERODHA">, string> = {
  CDSL: "Demat movement — the allotment or contract note covers it",
  NSE: "Exchange confirmation — the contract note covers it",
  BSE: "Exchange confirmation — the contract note covers it",
  CAMS: "Fund house notice",
  KFINTECH: "Fund house notice",
};

/** "06-10-2026" in the subject → 2026-10-06. */
function subjectDate(subject: string): string | null {
  const m = subject.match(/\b(\d{2})-(\d{2})-(\d{4})\b/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Read an investment email, or null when it isn't from one of these senders
 * (then it's a bank email for parseAlert).
 */
export function parseInvestEmail(email: { sender: string; subject: string; body: string }): ParsedInvest | null {
  const sender = investSenderOf(email.sender);
  if (!sender) return null;
  if (sender !== "ZERODHA") return { kind: "IGNORED", sender, reason: OTHER_REASON[sender] };

  const text = normalizeBody(email.body);
  if (/allotment report/i.test(email.subject)) {
    const section = text.match(/Allotment success\s+Fund\s+Amount\s+(.*?)(?=Allotment fail|Redemption|Best,|$)/i)?.[1] ?? "";
    const funds: FundAllotment[] = [];
    const item =
      /(.+?)\s+Folio no\.?:?\s*([\w/-]+)\s*,?\s*NAV:?\s*₹\s*([\d,.]+)\s*(?:Stamp Duty:?\s*₹\s*([\d,.]+))?\s*₹\s*([\d,.]+)\s+([\d.]+)\s*units/gi;
    for (const m of section.matchAll(item)) {
      const invested = parseAmount(m[5]);
      const units = Number(m[6]);
      const nav = parseAmount(m[3]);
      const stampDuty = m[4] ? parseAmount(m[4]) : 0;
      if (!(invested > 0 && units > 0 && nav > 0)) continue;
      funds.push({
        fund: m[1].trim().replace(/\s+/g, " "),
        folio: m[2] || null,
        nav,
        units,
        invested,
        stampDuty,
        total: round2(invested + stampDuty),
      });
    }
    if (funds.length) {
      return { kind: "MF_BUY", sender, occurredOn: subjectDate(email.subject), funds, excerpt: section.slice(0, 600) };
    }
    if (/Allotment fail/i.test(text)) return { kind: "IGNORED", sender, reason: "Coin allotment failed — nothing was bought" };
    return { kind: "IGNORED", sender, reason: "Coin allotment report with no allotted fund" };
  }
  const haystack = `${email.subject} ${text}`;
  for (const n of ZERODHA_NOTICES) if (n.re.test(haystack)) return { kind: "IGNORED", sender, reason: n.reason };
  return { kind: "IGNORED", sender, reason: "Zerodha notice" };
}

// ── matching a fund to a holding ─────────────────────────────────────────

const NOISE = new Set(["fund", "plan", "option", "the", "of", "and", "scheme"]);

/** "PARAG PARIKH FLEXI CAP FUND - DIRECT PLAN GROWTH" → {parag, parikh, flexi, cap, direct, growth}. */
export function fundWords(name: string): Set<string> {
  const words = name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/multi[\s-]+asset/g, "multiasset")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w && !NOISE.has(w));
  return new Set(words.map((w) => (w === "idcw" || w === "dividend" ? "idcw" : w)));
}

/**
 * How well a holding's name fits a fund from an email: null when it can't be
 * the same scheme (a Direct vs a Regular plan, Growth vs IDCW, or a word of
 * the holding's name missing), else the number of extra words — 0 is exact.
 */
export function fundFit(holding: string, fund: string): number | null {
  const h = fundWords(holding);
  const f = fundWords(fund);
  for (const pair of [["direct", "regular"], ["growth", "idcw"]] as const) {
    for (const side of pair) {
      const other = pair[0] === side ? pair[1] : pair[0];
      if ((h.has(side) && f.has(other)) || (f.has(side) && h.has(other))) return null;
    }
  }
  for (const w of h) if (!f.has(w)) return null;
  return f.size - h.size;
}

/** The holding a fund belongs to: the same folio, else the closest name; ties pick nothing. */
export function pickHolding<T extends { name: string; folio: string | null }>(fund: FundAllotment, rows: T[]): T | null {
  if (fund.folio) {
    const byFolio = rows.filter((r) => r.folio && r.folio === fund.folio);
    if (byFolio.length === 1) return byFolio[0];
  }
  let best: T[] = [];
  let bestFit = Infinity;
  for (const r of rows) {
    const fit = fundFit(r.name, fund.fund);
    if (fit == null) continue;
    if (fit < bestFit) {
      best = [r];
      bestFit = fit;
    } else if (fit === bestFit) best.push(r);
  }
  return best.length === 1 ? best[0] : null;
}
