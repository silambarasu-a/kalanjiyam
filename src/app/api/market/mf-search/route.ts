import { NextResponse } from "next/server";
import { requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { searchFunds } from "@/lib/market-search";

export type { MfSearchResult } from "@/lib/market-search";

export async function GET(request: Request) {
  try {
    await requireWorkspace("investments", "read");
    const q = new URL(request.url).searchParams.get("q") ?? "";
    return NextResponse.json(await searchFunds(q));
  } catch (e) {
    if (e instanceof WorkspaceAccessError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    console.error("[mf-search]", e);
    return NextResponse.json(
      { error: "Couldn't load the AMFI fund list" },
      { status: 502 },
    );
  }
}
