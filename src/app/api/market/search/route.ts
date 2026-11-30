import { NextResponse } from "next/server";
import { requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { searchStocks } from "@/lib/market-search";

export type { SymbolSearchResult } from "@/lib/market-search";

export async function GET(request: Request) {
  try {
    await requireWorkspace("investments", "read");
    const q = new URL(request.url).searchParams.get("q") ?? "";
    return NextResponse.json(await searchStocks(q));
  } catch (e) {
    if (e instanceof WorkspaceAccessError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    return NextResponse.json([]);
  }
}
