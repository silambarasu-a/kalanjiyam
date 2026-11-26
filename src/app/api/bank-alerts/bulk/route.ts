import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { bulkAct, markAlreadyRecorded } from "@/lib/bank-alerts/service";
import { SKIP_REASONS } from "@/lib/bank-alerts/labels";
import { errorResponse, sessionConnection } from "@/lib/bank-alerts/session";

// Resending paces Telegram messages a third of a second apart.
export const maxDuration = 60;

const ids = z.array(z.string().uuid()).min(1).max(200);
const schema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("skip"),
    ids,
    reason: z.enum(Object.keys(SKIP_REASONS) as [keyof typeof SKIP_REASONS, ...Array<keyof typeof SKIP_REASONS>]).nullable().optional(),
  }),
  z.object({ action: z.literal("already"), ids }),
  z.object({ action: z.literal("resend"), ids }),
  z.object({ action: z.literal("restore"), ids }),
  z.object({
    action: z.literal("undo"),
    items: z.array(z.object({ id: z.string().uuid(), to: z.enum(["PENDING", "DUPLICATE", "UNPARSED", "IGNORED"]) })).min(1).max(200),
  }),
  // One alert, linked to the entry the user picked (or to none).
  z.object({ action: z.literal("link"), id: z.string().uuid(), transactionId: z.string().uuid().nullable() }),
]);

/**
 * POST /api/bank-alerts/bulk — skip, mark as already recorded, resend to
 * Telegram, move back to "needs action", or undo one of those, over many
 * alerts at once. Each alert is handled on its own; the reply says which
 * went through and carries what an Undo needs.
 */
export async function POST(request: Request) {
  try {
    const { conn } = await sessionConnection();
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
    }
    const body = parsed.data;
    if (body.action === "link") {
      const before = await prisma.bankAlert.findUnique({ where: { id: body.id }, select: { status: true } });
      const r = await markAlreadyRecorded(conn, body.id, body.transactionId);
      if ("error" in r) return NextResponse.json({ error: r.error }, { status: 409 });
      const was = before?.status;
      return NextResponse.json({
        results: [{ id: body.id, ok: true, linked: r.linked }],
        undo: was === "PENDING" || was === "DUPLICATE" || was === "UNPARSED" ? [{ id: body.id, to: was }] : [],
      });
    }
    if (body.action === "undo") {
      return NextResponse.json(
        await bulkAct(conn, "undo", body.items.map((i) => i.id), {
          to: Object.fromEntries(body.items.map((i) => [i.id, i.to])),
        }),
      );
    }
    return NextResponse.json(
      await bulkAct(conn, body.action, body.ids, body.action === "skip" ? { reason: body.reason ?? null } : {}),
    );
  } catch (e) {
    return errorResponse(e, "bank-alerts/bulk");
  }
}
