import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { handleTelegramUpdate } from "@/lib/bank-alerts/service";
import type { TgUpdate } from "@/lib/bank-alerts/telegram";

/**
 * POST /api/telegram/webhook — Telegram delivers bot updates here. The
 * webhook is registered with a secret (scripts/telegram-webhook.mjs) that
 * Telegram echoes in X-Telegram-Bot-Api-Secret-Token; anything without it
 * is refused.
 *
 * Always answers 200 once authenticated: Telegram re-delivers on any other
 * status, and a reply that failed should be re-sent by the user, not
 * replayed by Telegram minutes later.
 */
function secretMatches(got: string | null): boolean {
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!expected || !got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: Request) {
  if (!secretMatches(request.headers.get("x-telegram-bot-api-secret-token"))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const update = (await request.json().catch(() => null)) as TgUpdate | null;
  if (update) {
    try {
      await handleTelegramUpdate(update);
    } catch (e) {
      console.error("[telegram/webhook]", e);
    }
  }
  return NextResponse.json({ ok: true });
}
