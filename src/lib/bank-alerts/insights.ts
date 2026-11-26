/**
 * What an open alert probably is, beyond "an expense": read from the payee's
 * name and from the other open alerts. Pure — the caller passes the rows —
 * so the bank-alerts page and its tests share it.
 */
import { norm } from "./match";

export type InsightAlert = {
  id: string;
  direction: "DEBIT" | "CREDIT" | null;
  amount: number | null;
  accountId: string | null;
  cardId: string | null;
  counterparty: string | null;
  /** When the email arrived. */
  at: Date;
};

export type PairKind = "transfer" | "reversal";
export type Pair = { pairId: string; kind: PairKind };

export type HintKind = "transfer" | "card" | "broker" | "wallet" | "invest" | "loan" | "bill";

const HOUR = 3_600_000;
/** A transfer's credit usually lands within minutes; allow a day and a half. */
const TRANSFER_WINDOW = 36 * HOUR;
/** A failed UPI payment comes back within hours, sometimes the next day. */
const REVERSAL_WINDOW = 48 * HOUR;

/**
 * Pair debits with credits of the same amount:
 * - a reversal: the money came back to the same account or card soon after;
 * - a transfer: it left one of your accounts and arrived in another.
 * Each alert pairs at most once, with the closest in time. Card alerts can
 * be reversed but are never one side of a transfer.
 */
export function findPairs(open: InsightAlert[]): Map<string, Pair> {
  const out = new Map<string, Pair>();
  const debits = open.filter((a) => a.direction === "DEBIT" && a.amount != null);
  const credits = open.filter((a) => a.direction === "CREDIT" && a.amount != null);
  const sameMoney = (d: InsightAlert, c: InsightAlert) => Math.abs((d.amount ?? 0) - (c.amount ?? 0)) < 0.005;

  const take = (
    kind: PairKind,
    fits: (d: InsightAlert, c: InsightAlert) => boolean,
  ) => {
    const options: Array<{ d: InsightAlert; c: InsightAlert; gap: number }> = [];
    for (const d of debits) {
      if (out.has(d.id)) continue;
      for (const c of credits) {
        if (out.has(c.id) || !sameMoney(d, c) || !fits(d, c)) continue;
        options.push({ d, c, gap: Math.abs(c.at.getTime() - d.at.getTime()) });
      }
    }
    options.sort((x, y) => x.gap - y.gap);
    for (const { d, c } of options) {
      if (out.has(d.id) || out.has(c.id)) continue;
      out.set(d.id, { pairId: c.id, kind });
      out.set(c.id, { pairId: d.id, kind });
    }
  };

  take("reversal", (d, c) => {
    const sameSource = d.cardId ? d.cardId === c.cardId : !!d.accountId && d.accountId === c.accountId && !c.cardId;
    const after = c.at.getTime() - d.at.getTime();
    return sameSource && after >= -HOUR && after <= REVERSAL_WINDOW;
  });
  take("transfer", (d, c) =>
    !d.cardId && !c.cardId && !!d.accountId && !!c.accountId && d.accountId !== c.accountId &&
    Math.abs(c.at.getTime() - d.at.getTime()) <= TRANSFER_WINDOW,
  );
  return out;
}

const WORDS: Array<[HintKind, RegExp, "DEBIT" | "CREDIT" | "ANY"]> = [
  ["card", /\b(cred|cred club|billdesk|bbps|credit cards?|cc payment|card payment|cardbill)\b/, "DEBIT"],
  ["broker", /\b(zerodha|groww|upstox|kite|angel one|angel broking|dhan|icici securities|hdfc securities|kotak securities|5paisa|paytm money)\b/, "ANY"],
  ["invest", /\b(iccl|indian clearing|bse star|bse limited|nse clearing|nsccl|mutual fund|mf utilities|cams|camsonline|kfin|kfintech)\b/, "DEBIT"],
  ["loan", /\b(emi|loan|loans|housing finance|home finance|bajaj finance|hdb financial|tata capital|ach d)\b/, "DEBIT"],
  ["bill", /\b(airtel|jio|vodafone|bsnl|tneb|tangedco|bescom|electricity|recharge|broadband|fibernet|tata play|dth|indane|bharat gas|hp gas|water board)\b/, "DEBIT"],
];

/**
 * A hint from the payee's name. `ownNames` are words of the user's name
 * (a transfer to yourself), `walletNames` their wallet accounts' names as
 * `walletPhrase` gives them (a top-up when the payee carries one whole).
 */
export function hintFromPayee(
  a: Pick<InsightAlert, "direction" | "counterparty">,
  ctx: { ownNames: string[]; walletNames: string[] },
): HintKind | null {
  const party = norm(a.counterparty ?? "");
  if (!party || !a.direction) return null;
  const padded = ` ${party} `;
  if (ctx.ownNames.some((w) => w.length >= 4 && padded.includes(` ${w} `))) return "transfer";
  if (a.direction === "DEBIT" && ctx.walletNames.some((w) => w.length >= 3 && padded.includes(` ${w} `))) {
    return "wallet";
  }
  for (const [kind, re, dir] of WORDS) {
    if ((dir === "ANY" || dir === a.direction) && re.test(party)) return kind;
  }
  return null;
}

/** The words of a person's name worth matching on. */
export function nameWords(name: string | null | undefined): string[] {
  return norm(name ?? "")
    .split(" ")
    .filter((w) => w.length >= 4);
}

/** A wallet account's name as the payee would spell it: "Amazon Pay Wallet" → "amazon pay". */
export function walletPhrase(name: string): string {
  return norm(name)
    .split(" ")
    .filter((w) => !["wallet", "account", "balance", "upi"].includes(w))
    .join(" ");
}
