import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { resendAlert, skipAlert } from "@/lib/bank-alerts/service";
import { alertDetail } from "@/lib/bank-alerts/page-data";
import { errorResponse, sessionConnection } from "@/lib/bank-alerts/session";

/** GET /api/bank-alerts/:id — one alert in full, with the entries it may already be. */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { conn, actor } = await sessionConnection();
    const { id } = await context.params;
    const detail = await alertDetail(conn, actor, id);
    if (!detail) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json(detail);
  } catch (e) {
    return errorResponse(e, "bank-alerts/:id");
  }
}

const schema = z.object({ action: z.enum(["skip", "resend"]) });

/** PATCH /api/bank-alerts/:id { action: "skip" | "resend" } — own alerts only. */
export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireWorkspace("transactions", "write");
    const { id } = await context.params;
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: "Unknown action" }, { status: 400 });

    const alert = await prisma.bankAlert.findUnique({
      where: { id },
      select: { status: true, connection: { select: { id: true, userId: true, workspaceId: true, telegramChatId: true } } },
    });
    if (!alert || alert.connection.workspaceId !== ctx.workspaceId || alert.connection.userId !== ctx.userId) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (parsed.data.action === "skip") {
      const ok = await skipAlert(id, alert.connection.id);
      if (!ok) return NextResponse.json({ error: "Already handled" }, { status: 409 });
      return NextResponse.json({ ok: true });
    }
    if (!alert.connection.telegramChatId) {
      return NextResponse.json({ error: "Connect Telegram first" }, { status: 409 });
    }
    await resendAlert(id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    if (e instanceof WorkspaceAccessError) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error("[bank-alerts/:id]", e);
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}
