import { NextResponse } from "next/server";
import { z } from "zod";
import {
  connectionForTelegramUser,
  FormError,
  formSubmit,
  formView,
} from "@/lib/bank-alerts/service";
import { verifyInitData } from "@/lib/bank-alerts/telegram";

/**
 * The Fill-in Mini App's API. There is no NextAuth session inside Telegram:
 * the page sends Telegram's signed launch data (Telegram.WebApp.initData)
 * in X-Telegram-Init-Data, which proves which Telegram user is asking; that
 * user's linked connection decides the workspace and the user it acts as.
 */
async function connectionFrom(request: Request) {
  const who = verifyInitData(request.headers.get("x-telegram-init-data") ?? "");
  if (!who) throw new FormError("Open this from the bot's 📝 Fill in button.", 403);
  const conn = await connectionForTelegramUser(who.userId);
  if (!conn) throw new FormError("This Telegram account isn't linked to Kalanjiyam.", 403);
  return conn;
}

function err(e: unknown) {
  if (e instanceof FormError) return NextResponse.json({ error: e.message }, { status: e.status });
  console.error("[tg/alerts]", e);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const conn = await connectionFrom(request);
    const { id } = await context.params;
    return NextResponse.json(await formView(conn, id));
  } catch (e) {
    return err(e);
  }
}

const submitSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("skip") }),
  z.object({
    action: z.literal("record"),
    source: z.string().regex(/^(account|card):[0-9a-f-]{36}$/, "Pick an account or card"),
    amount: z.number().finite().positive("Enter an amount more than ₹0").max(1e10).optional(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a valid date").optional(),
    categoryId: z.string().uuid().nullable(),
    description: z.string().max(200),
    splits: z
      .array(
        z.object({
          contactId: z.string().uuid(),
          amount: z.number().finite().nonnegative(),
          isRecoverable: z.boolean(),
        }),
      )
      .max(50),
    recordAnyway: z.boolean().optional(),
  }),
]);

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const conn = await connectionFrom(request);
    const { id } = await context.params;
    const parsed = submitSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
    }
    return NextResponse.json(await formSubmit(conn, id, parsed.data));
  } catch (e) {
    return err(e);
  }
}
