import { NextResponse } from "next/server";
import { requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { connectionForUser, FormError, loadActor } from "./service";

/**
 * The signed-in user's bank-alert connection in their active workspace,
 * and the actor the service acts as — for the web page's routes. Alerts
 * belong to the user whose mailbox they came from, so only theirs show.
 */
export async function sessionConnection() {
  const ctx = await requireWorkspace("transactions", "write");
  const conn = await connectionForUser(ctx.workspaceId, ctx.userId);
  if (!conn) throw new WorkspaceAccessError(404, "Set up bank alerts in Settings first");
  const actor = await loadActor(conn);
  if (!actor) throw new WorkspaceAccessError(403, "Forbidden");
  return { ctx, conn, actor };
}

export function errorResponse(e: unknown, label: string) {
  if (e instanceof WorkspaceAccessError || e instanceof FormError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  console.error(`[${label}]`, e);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}
