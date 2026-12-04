/**
 * Name matching for Telegram replies — categories by title, contacts by
 * member name. Pure: callers pass in the rows they are allowed to pick from.
 */

export function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9஀-௿]+/g, " ")
    .trim();
}

function singular(s: string): string {
  return s.endsWith("ies") ? s.slice(0, -3) + "y" : s.endsWith("s") ? s.slice(0, -1) : s;
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

export type CategoryRow = {
  id: string;
  name: string;
  parentName: string | null;
};

export function categoryLabel(c: CategoryRow): string {
  return c.parentName ? `${c.parentName} › ${c.name}` : c.name;
}

export type CategoryMatch =
  | { kind: "MATCH"; category: CategoryRow }
  | { kind: "NONE"; suggestions: CategoryRow[] };

/**
 * Everyday words for the default categories. Only used when the target
 * category exists in the list being matched, and never over a direct hit.
 */
const SYNONYMS: Record<string, string> = {
  petrol: "fuel",
  diesel: "fuel",
  cng: "fuel",
  veg: "grocery",
  vegetables: "grocery",
  veggies: "grocery",
  provisions: "grocery",
  kirana: "grocery",
  swiggy: "takeaway delivery",
  zomato: "takeaway delivery",
  uber: "cab taxi",
  ola: "cab taxi",
  rapido: "cab taxi",
  auto: "auto rickshaw",
  eb: "electricity",
  tneb: "electricity",
  current: "electricity",
  recharge: "mobile phone",
  tablets: "medicines pharmacy",
  medicine: "medicines pharmacy",
  pharmacy: "medicines pharmacy",
  medicals: "medicines pharmacy",
  chemist: "medicines pharmacy",
  hospital: "hospital",
  hospitals: "hospital",
  clinic: "hospital",
  healthcare: "hospital",
  nursing: "hospital",
  lab: "diagnostic lab",
  labs: "diagnostic lab",
  diagnostics: "diagnostic lab",
  scans: "diagnostic lab",
  dental: "dental",
  dentist: "dental",
  opticals: "vision eyewear",
  optical: "vision eyewear",
  tea: "cafe snacks",
  coffee: "cafe snacks",
  snacks: "cafe snacks",
  food: "food and dining",
  lunch: "food and dining",
  dinner: "food and dining",
  breakfast: "food and dining",
  haircut: "salon beauty",
  salon: "salon beauty",
};

/** "Medicines / Pharmacy" answers to "medicines", "pharmacy" and the whole. */
function namesOf(row: CategoryRow): string[] {
  const whole = norm(row.name);
  const alts = row.name.split("/").map(norm).filter(Boolean);
  return Array.from(new Set([whole, ...alts]));
}

function rankRow(t: string, row: CategoryRow): number {
  const names = namesOf(row);
  const parent = row.parentName ? norm(row.parentName) : "";
  if (names.some((n) => t === n || (parent && t === `${parent} ${n}`))) return 1;
  if (names.some((n) => singular(t) === singular(n))) return 2;
  if (t.length >= 3 && names.some((n) => n.startsWith(t))) return 3;
  if (t.length >= 3 && names.some((n) => ` ${n} `.includes(` ${t} `))) return 4;
  // Last: the title only reaches into the parent's name ("vehicle fu…"),
  // so a parent beats its own children on a word they share.
  if (t.length >= 3 && parent && names.some((n) => `${parent} ${n}`.startsWith(t))) return 5;
  return 0;
}

function best(t: string, rows: CategoryRow[]): CategoryRow[] {
  let top: CategoryRow[] = [];
  let bestRank = Infinity;
  for (const row of rows) {
    const r = rankRow(t, row);
    if (!r) continue;
    if (r < bestRank) {
      bestRank = r;
      top = [row];
    } else if (r === bestRank) top.push(row);
  }
  return top;
}

/**
 * Best rank wins; a tie at the best rank is not a match (the caller offers
 * the tied rows as buttons). Ranks: exact name, a "/" alternative or the
 * "parent › name" path; then singular/plural; then a prefix of the name;
 * then a whole word of it; then a prefix of the path. A synonym
 * ("petrol" → Fuel) is tried only when nothing hits.
 */
export function matchCategory(title: string, rows: CategoryRow[]): CategoryMatch {
  const t = norm(title.replace(/[›>]/g, " ").replace(/\//g, " "));
  if (!t) return { kind: "NONE", suggestions: [] };

  let top = best(t, rows);
  if (top.length === 0 && SYNONYMS[t]) top = best(SYNONYMS[t], rows);
  if (top.length === 1) return { kind: "MATCH", category: top[0] };
  if (top.length > 1) return { kind: "NONE", suggestions: top.slice(0, 6) };

  // Nothing matched: suggest the nearest names, word against word, so a
  // typo inside a longer title ("grocerys veg") still finds Grocery.
  const words = t.split(" ").filter((w) => w.length >= 3);
  const scored = rows
    .map((row) => {
      const catWords = namesOf(row).flatMap((n) => n.split(" ")).filter((w) => w.length >= 3);
      // Two edits from four letters up (a swapped pair is two), one below.
      let d = Infinity;
      for (const w of words) {
        const limit = w.length >= 4 ? 2 : 1;
        for (const c of catWords) {
          const dist = levenshtein(w, c);
          if (dist <= limit) d = Math.min(d, dist);
        }
      }
      return { row, d };
    })
    .filter((s) => Number.isFinite(s.d))
    .sort((a, b) => a.d - b.d || a.row.name.localeCompare(b.row.name));
  return { kind: "NONE", suggestions: scored.slice(0, 4).map((s) => s.row) };
}

/**
 * A first guess at the category from the payee's name ("SWIGGY LIMITED" →
 * Takeaway, "SRI MURUGAN PETROL BUNK" → Fuel), for the form to start with.
 * Only a word from the everyday list above counts, so a person's name never
 * lands on a category by a loose prefix or typo match.
 */
export function categoryFromPayee(payee: string | null, rows: CategoryRow[]): CategoryRow | null {
  if (!payee) return null;
  // "HEALTH CARE" is one word of meaning split in two.
  for (const word of norm(payee).replace(/\bhealth ?care\b/g, "healthcare").split(" ")) {
    if (!SYNONYMS[word]) continue;
    const m = matchCategory(word, rows);
    if (m.kind === "MATCH") return m.category;
  }
  return null;
}

export type ContactRow = {
  id: string;
  name: string;
  relationship: string | null;
};

export type ContactMatch =
  | { kind: "MATCH"; contact: ContactRow }
  | { kind: "AMBIGUOUS"; candidates: ContactRow[] }
  | { kind: "NONE" };

/**
 * Exact name, then exact relationship ("Amma", "Appa"), then the first word
 * of the name, then a prefix, then a whole-word match. A tie is ambiguous:
 * guessing the wrong person is worse than asking.
 */
export function matchContact(input: string, rows: ContactRow[]): ContactMatch {
  const t = norm(input);
  if (!t) return { kind: "NONE" };
  const ranked: Array<{ row: ContactRow; rank: number }> = [];
  for (const row of rows) {
    const name = norm(row.name);
    const rel = row.relationship ? norm(row.relationship) : "";
    let rank = 0;
    if (t === name) rank = 1;
    else if (rel && t === rel) rank = 2;
    else if (name.split(" ")[0] === t) rank = 3;
    else if (t.length >= 3 && name.startsWith(t)) rank = 4;
    else if (t.length >= 3 && ` ${name} `.includes(` ${t} `)) rank = 5;
    if (rank) ranked.push({ row, rank });
  }
  if (!ranked.length) return { kind: "NONE" };
  const best = Math.min(...ranked.map((r) => r.rank));
  const top = ranked.filter((r) => r.rank === best).map((r) => r.row);
  return top.length === 1
    ? { kind: "MATCH", contact: top[0] }
    : { kind: "AMBIGUOUS", candidates: top };
}

/**
 * The contact a payment went to or came from, read off the payee
 * ("RAMESH KUMAR S" → Ramesh Kumar, "ramesh.k@okaxis" → Ramesh): every word
 * of the contact's name, or else their first name, appears as a whole word
 * in the payee. Short names (under four letters) and ties match nothing —
 * a wrong guess here would move money to the wrong person's balance.
 */
export function contactFromPayee<T extends { id: string; name: string }>(payee: string | null, rows: T[]): T | null {
  if (!payee || payee.includes("*")) return null;
  const words = new Set(norm(payee).split(" "));
  const full = rows.filter((r) => {
    const parts = norm(r.name).split(" ").filter(Boolean);
    return parts.length > 0 && parts.join("").length >= 4 && parts.every((p) => words.has(p));
  });
  if (full.length) {
    // "Ramesh Kumar" over "Ramesh" when the payee carries both words.
    const size = (r: T) => norm(r.name).split(" ").length;
    const most = Math.max(...full.map(size));
    const best = full.filter((r) => size(r) === most);
    return best.length === 1 ? best[0] : null;
  }
  const first = rows.filter((r) => {
    const f = norm(r.name).split(" ")[0] ?? "";
    return f.length >= 4 && words.has(f);
  });
  return first.length === 1 ? first[0] : null;
}
