/**
 * The Telegram reply grammar — pure, so it is testable without a bot.
 *
 *   title | description | members
 *
 * - title       matched to a category ("Fuel", "Groceries", "Vehicle › Fuel").
 * - description the transaction's text. Optional.
 * - members     comma separated. Each one is a contact name, optionally with
 *               a share ("Ravi 300", "Ravi 40%") and "owes" (or a trailing *)
 *               when that share is money they owe back. Without "owes" the
 *               contact is only tagged — the dialog's "Tag only" split.
 *               "me" stands for your own share.
 *
 * Without "|" the lines of a multi-line message are read as the three parts,
 * so a phone reply can use line breaks instead.
 */

export type ReplyMember = {
  /** As typed, minus the share and the owes marker. */
  name: string;
  isMe: boolean;
  amount: number | null;
  percent: number | null;
  owes: boolean;
};

export type ParsedReply =
  | { kind: "SKIP" }
  | { kind: "RECORD"; title: string; description: string; members: ReplyMember[] }
  | { kind: "ERROR"; message: string };

const ME = new Set(["me", "myself", "self", "i", "mine", "my share"]);
const SKIP = /^(skip|ignore|x|no|not mine|transfer)$/i;
const OWES = /(?:^|\s)(?:owes?|owed|to recover|recover)(?=\s|$)/i;
const TAG_ONLY = /(?:^|\s)(?:track|tag|tag only|gift)(?=\s|$)/i;
const SHARE = /(?:^|\s)(?:₹|rs\.?\s*)?(\d+(?:\.\d{1,2})?)\s*(%)?(?=\s|$)/i;

export function parseMember(raw: string): ReplyMember | { error: string } {
  let s = raw.trim().replace(/\s+/g, " ");
  let owes = false;
  if (s.endsWith("*")) {
    owes = true;
    s = s.slice(0, -1).trim();
  }
  if (OWES.test(s)) {
    owes = true;
    s = s.replace(OWES, " ").trim();
  }
  s = s.replace(TAG_ONLY, " ").trim();

  let amount: number | null = null;
  let percent: number | null = null;
  const share = s.match(SHARE);
  if (share) {
    const n = Number(share[1]);
    if (share[2]) percent = n;
    else amount = n;
    s = (s.slice(0, share.index) + " " + s.slice((share.index ?? 0) + share[0].length))
      .replace(/\s+/g, " ")
      .trim();
  }
  if (!s) return { error: `“${raw.trim()}” has no name` };
  if (percent != null && (percent <= 0 || percent > 100)) {
    return { error: `${s}: a share must be between 0 and 100%` };
  }
  if (amount != null && amount <= 0) return { error: `${s}: a share must be more than ₹0` };
  const isMe = ME.has(s.toLowerCase());
  if (isMe && owes) return { error: "“me” can't owe yourself" };
  return { name: s, isMe, amount, percent, owes };
}

export function parseReply(text: string): ParsedReply {
  const t = text.trim();
  if (!t) return { kind: "ERROR", message: "Empty reply" };
  if (SKIP.test(t)) return { kind: "SKIP" };

  let parts = t.includes("|") ? t.split("|") : t.split(/\r?\n/);
  parts = parts.map((p) => p.trim());
  if (parts.length > 3) {
    return { kind: "ERROR", message: "Use at most three parts: title | description | members" };
  }
  const [title = "", description = "", membersRaw = ""] = parts;

  const members: ReplyMember[] = [];
  for (const chunk of membersRaw.split(/[,;]/)) {
    if (!chunk.trim()) continue;
    const m = parseMember(chunk);
    if ("error" in m) return { kind: "ERROR", message: m.error };
    members.push(m);
  }
  const names = members.map((m) => (m.isMe ? "me" : m.name.toLowerCase()));
  if (new Set(names).size !== names.length) {
    return { kind: "ERROR", message: "A member is listed twice" };
  }
  if (!title && !description && members.length === 0) {
    return { kind: "ERROR", message: "Nothing to record — send at least a title" };
  }
  return { kind: "RECORD", title, description, members };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Turn the members into rupee shares of `total`.
 *
 * Members with an amount or percent keep it; the rest split what is left
 * equally (paise-rounded, remainder on the last — the dialog's recalcEqual).
 * When everyone has a fixed share, what is left is yours and is not split.
 * So "Ravi owes, Kumar owes" splits the whole bill between the two of them,
 * like the dialog's equal mode, and "me, Ravi owes" splits it in half.
 */
export function allocateShares(
  total: number,
  members: ReplyMember[],
): { shares: Array<{ member: ReplyMember; amount: number }> } | { error: string } {
  const fixed = members.map((m) =>
    m.amount != null ? m.amount : m.percent != null ? round2((total * m.percent) / 100) : null,
  );
  const fixedSum = round2(fixed.reduce<number>((a, v) => a + (v ?? 0), 0));
  const flexIdx = fixed.flatMap((v, i) => (v == null ? [i] : []));
  const left = round2(total - fixedSum);
  if (left < -0.005) {
    return { error: `The shares add up to ₹${fixedSum}, more than the ₹${total} spent` };
  }
  const amounts = fixed.slice() as Array<number | null>;
  if (flexIdx.length > 0) {
    const base = Math.floor((left * 100) / flexIdx.length) / 100;
    flexIdx.forEach((idx, k) => {
      amounts[idx] = k === flexIdx.length - 1 ? round2(left - base * (flexIdx.length - 1)) : base;
    });
  }
  const shares = members.map((member, i) => ({ member, amount: amounts[i] ?? 0 }));
  const zero = shares.find((s) => !s.member.isMe && s.amount <= 0);
  if (zero) return { error: `${zero.member.name}'s share comes to ₹0` };
  return { shares };
}

export const REPLY_HELP = [
  "Reply to an alert with:",
  "<code>title | description | members</code>",
  "",
  "• <b>title</b> picks the category — <i>Fuel</i>, <i>Groceries</i>, <i>Vehicle › Fuel</i>",
  "• <b>description</b> is the transaction's text (optional)",
  "• <b>members</b> are contacts, comma separated:",
  "   <i>Amma</i> — tagged only, nothing owed",
  "   <i>Ravi owes</i> (or <i>Ravi*</i>) — their share is owed back to you",
  "   <i>Ravi 300 owes</i>, <i>Amma 40%</i> — a set share",
  "   <i>me</i> — includes your own share in an equal split",
  "",
  "Examples:",
  "<code>Fuel | Bike full tank</code>",
  "<code>Dining | Dinner at Anjappar | me, Ravi owes, Kumar owes</code>",
  "<code>Groceries | Weekly vegetables | Amma</code>",
  "",
  "Send <code>skip</code> (or tap Skip) for transfers, card bill payments, or anything you'll record yourself.",
  "/pending lists alerts still waiting for a reply.",
].join("\n");
