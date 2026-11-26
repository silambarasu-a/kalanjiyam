import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { findCandidates } from "@/lib/bank-alerts/service";
import { errorResponse, sessionConnection } from "@/lib/bank-alerts/session";

/** GET /api/bank-alerts/:id/candidates?q= — entries this alert may already be recorded as. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { conn, actor } = await sessionConnection();
    const { id } = await context.params;
    const alert = await prisma.bankAlert.findUnique({ where: { id } });
    if (!alert || alert.connectionId !== conn.id) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const q = new URL(request.url).searchParams.get("q")?.slice(0, 100) ?? undefined;
    return NextResponse.json({ candidates: await findCandidates(actor, alert, q) });
  } catch (e) {
    return errorResponse(e, "bank-alerts/candidates");
  }
}
