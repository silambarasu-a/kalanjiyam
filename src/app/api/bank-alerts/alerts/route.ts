import { NextResponse } from "next/server";
import { listAlerts, TABS, type Tab } from "@/lib/bank-alerts/page-data";
import { errorResponse, sessionConnection } from "@/lib/bank-alerts/session";

/**
 * GET /api/bank-alerts/alerts?tab=&dir=&bank=&q=&from=&to=&offset=
 * The bank-alerts page's list: the signed-in user's alerts for one tab,
 * with tab counts, the needs-action summary and agent / Telegram health.
 */
export async function GET(request: Request) {
  try {
    const { conn, actor } = await sessionConnection();
    const p = new URL(request.url).searchParams;
    const tab = (p.get("tab") ?? "needs") as Tab;
    if (!(tab in TABS)) return NextResponse.json({ error: "Unknown tab" }, { status: 400 });
    const dir = p.get("dir");
    const sub = p.get("sub");
    const date = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);
    return NextResponse.json(
      await listAlerts(conn, actor, {
        tab,
        dir: dir === "in" || dir === "out" ? dir : undefined,
        sub: sub === "new" || sub === "match" || sub === "unread" ? sub : undefined,
        bank: p.get("bank")?.slice(0, 20) || undefined,
        q: p.get("q")?.slice(0, 100) || undefined,
        from: date(p.get("from")),
        to: date(p.get("to")),
        offset: Number(p.get("offset") ?? 0) || 0,
      }),
    );
  } catch (e) {
    return errorResponse(e, "bank-alerts/alerts");
  }
}
