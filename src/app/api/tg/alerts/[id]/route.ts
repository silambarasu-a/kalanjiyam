import { NextResponse } from "next/server";
import {
  connectionForTelegramUser,
  FormError,
  formSearch,
  formSubmit,
  formView,
} from "@/lib/bank-alerts/service";
import { verifyInitData } from "@/lib/bank-alerts/telegram";
import { formSubmitSchema } from "@/lib/bank-alerts/form-schema";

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
    const url = new URL(request.url);
    const search = url.searchParams.get("search");
    // The form's fund and stock pickers search through here.
    if (search === "fund" || search === "stock") {
      return NextResponse.json(await formSearch(conn, search, url.searchParams.get("q") ?? ""));
    }
    return NextResponse.json(await formView(conn, id));
  } catch (e) {
    return err(e);
  }
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const conn = await connectionFrom(request);
    const { id } = await context.params;
    const parsed = formSubmitSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
    }
    return NextResponse.json(await formSubmit(conn, id, parsed.data));
  } catch (e) {
    return err(e);
  }
}
