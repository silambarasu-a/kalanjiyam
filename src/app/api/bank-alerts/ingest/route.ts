import { NextResponse } from "next/server";
import { z } from "zod";
import {
  connectionForIngestToken,
  IngestAuthError,
  ingestAlerts,
} from "@/lib/bank-alerts/service";

/**
 * POST /api/bank-alerts/ingest — called by the Mac mail agent
 * (tools/mail-agent) with `Authorization: Bearer <ingest token>`. The token
 * names the connection, and so the user and workspace the alerts belong to.
 *
 * Idempotent per Message-ID: re-posting a message returns ALREADY_SEEN.
 */
const messageSchema = z.object({
  messageId: z.string().min(1).max(500),
  sender: z.string().max(500),
  subject: z.string().max(1000),
  receivedAt: z.string().datetime({ offset: true }),
  // Alert bodies are a few KB; anything far bigger is not an alert.
  body: z.string().max(100_000),
});
const bodySchema = z.object({ messages: z.array(messageSchema).min(1).max(50) });

export async function POST(request: Request) {
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const conn = await connectionForIngestToken(token);
  if (!conn) return NextResponse.json({ error: "Invalid token" }, { status: 401 });

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid body" }, { status: 400 });
  }
  try {
    const results = await ingestAlerts(conn, parsed.data.messages);
    return NextResponse.json({ results });
  } catch (e) {
    if (e instanceof IngestAuthError) return NextResponse.json({ error: e.message }, { status: 403 });
    console.error("[bank-alerts/ingest]", e);
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}
