import { NextResponse } from "next/server";
import { formSearch, formSubmit, formView } from "@/lib/bank-alerts/service";
import { formSubmitSchema } from "@/lib/bank-alerts/form-schema";
import { errorResponse, sessionConnection } from "@/lib/bank-alerts/session";

/**
 * The record form on the web page: the same view and save as the Telegram
 * Mini App (/api/tg/alerts/:id), signed in with the app session instead.
 */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { conn } = await sessionConnection();
    const { id } = await context.params;
    const url = new URL(request.url);
    const search = url.searchParams.get("search");
    if (search === "fund" || search === "stock") {
      return NextResponse.json(await formSearch(conn, search, url.searchParams.get("q") ?? ""));
    }
    return NextResponse.json(await formView(conn, id));
  } catch (e) {
    return errorResponse(e, "bank-alerts/form");
  }
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { conn } = await sessionConnection();
    const { id } = await context.params;
    const parsed = formSubmitSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
    }
    return NextResponse.json(await formSubmit(conn, id, parsed.data));
  } catch (e) {
    return errorResponse(e, "bank-alerts/form");
  }
}
