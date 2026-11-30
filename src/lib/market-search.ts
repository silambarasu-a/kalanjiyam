/**
 * Fund and stock lookups behind the pickers: AMFI's scheme list (mutual
 * funds) and Yahoo Finance's symbol search (stocks and ETFs). Shared by the
 * app's /api/market routes and the bank-alert form, which also runs inside
 * Telegram where there's no app session to call those routes with.
 */
import YahooFinance from "yahoo-finance2";
import { loadAmfiSchemes, type AmfiScheme } from "@/lib/amfi";

export interface MfSearchResult {
  /** AMFI scheme code — stable id, usable later for NAV lookups. */
  schemeCode: string;
  /** Official scheme name as published in the AMFI NAV feed. */
  name: string;
  /** AMC, e.g. "HDFC Mutual Fund". */
  fundHouse: string;
  /** Latest NAV (₹). Null when AMFI reports "N.A.". */
  nav: number | null;
  /** NAV as-of date, AMFI's own "04-Aug-2026" format. */
  navDate: string | null;
}

export interface SymbolSearchResult {
  symbol: string;
  name: string;
  exchange: string;
  exchangeDisplay: string;
  type: string;
}

/** Up to 15 schemes whose name and fund house hold every word typed, closest first. Throws when AMFI can't be loaded. */
export async function searchFunds(query: string): Promise<MfSearchResult[]> {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  const schemes = await loadAmfiSchemes();
  const tokens = q.split(/\s+/).filter(Boolean);
  return schemes
    .filter((s) => tokens.every((t) => s.searchText.includes(t)))
    .sort((a, b) => {
      const rank = (s: AmfiScheme) => {
        const n = s.name.toLowerCase();
        if (n.startsWith(q)) return 0;
        if (n.includes(q)) return 1;
        return 2;
      };
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    })
    .slice(0, 15)
    .map((s) => ({ schemeCode: s.schemeCode, name: s.name, fundHouse: s.fundHouse, nav: s.nav, navDate: s.navDate }));
}

/** The AMFI scheme with this code, or null — also null when AMFI can't be reached. */
export async function fundByCode(code: string): Promise<MfSearchResult | null> {
  try {
    const s = (await loadAmfiSchemes()).find((x) => x.schemeCode === code);
    return s ? { schemeCode: s.schemeCode, name: s.name, fundHouse: s.fundHouse, nav: s.nav, navDate: s.navDate } : null;
  } catch {
    return null;
  }
}

const yf = new YahooFinance({ suppressNotices: ["yahooSurvey"] });

const EXCHANGE_MAP: Record<string, string> = {
  NSI: "NSE",
  BOM: "BSE",
  BSE: "BSE",
  NMS: "NASDAQ",
  NGM: "NASDAQ",
  NIM: "NASDAQ",
  NYQ: "NYSE",
  PCX: "NYSE",
  ASE: "NYSE",
};

type YahooQuote = Record<string, unknown>;

function toResults(quotes: YahooQuote[]): SymbolSearchResult[] {
  return quotes
    .filter((item) => {
      const qt = "quoteType" in item ? item.quoteType : undefined;
      return (qt === "EQUITY" || qt === "ETF") && typeof item.symbol === "string";
    })
    .slice(0, 7)
    .map((item) => {
      const exchange = "exchange" in item ? (item.exchange as string) : "";
      return {
        symbol: item.symbol as string,
        name:
          ("longname" in item ? (item.longname as string) : undefined) ??
          ("shortname" in item ? (item.shortname as string) : undefined) ??
          (item.symbol as string),
        exchange: EXCHANGE_MAP[exchange] ?? exchange ?? "",
        exchangeDisplay: EXCHANGE_MAP[exchange] ?? exchange ?? "",
        type: "quoteType" in item ? (item.quoteType as string) : "",
      };
    });
}

/**
 * Up to 7 stocks and ETFs matching a name or ticker; empty when Yahoo fails.
 * Yahoo's search now and then answers a query it knows with nothing — seen
 * for "INFOSYS" on a fresh server while "infosys" worked, and the other way
 * round for "eternal" — so an empty or failed answer is asked again in the
 * other case, then once more as typed.
 */
export async function searchStocks(query: string): Promise<SymbolSearchResult[]> {
  const safe = query.trim().replace(/[^A-Za-z0-9 .\-^]/g, "");
  if (!safe) return [];
  const other = safe === safe.toLowerCase() ? safe.toUpperCase() : safe.toLowerCase();
  const tries = other === safe ? [safe, safe] : [safe, other, safe];
  let failure: unknown = null;
  for (let i = 0; i < tries.length; i++) {
    if (i > 0 && tries[i] === tries[i - 1]) await new Promise((r) => setTimeout(r, 350));
    try {
      // validateResult: false — Yahoo adds fields (e.g. prevName/nameChangeDate)
      // faster than the library's schema tracks them, and a validation throw
      // here surfaces to the user as "No matches." The mapping only reads
      // fields it checks for, so unvalidated extras are harmless.
      const found = (await yf.search(tries[i], { quotesCount: 8, newsCount: 0 }, { validateResult: false })) as {
        quotes?: YahooQuote[];
      };
      const results = toResults(found.quotes ?? []);
      if (results.length) return results;
    } catch (e) {
      failure = e;
    }
  }
  if (failure) console.warn("[market-search] Yahoo search failed", (failure as Error).message);
  return [];
}
