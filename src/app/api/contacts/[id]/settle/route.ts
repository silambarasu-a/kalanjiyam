import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { contactBulkSettleSchema } from "@/lib/validators-domain";
import {
  CHARGE_OVERSETTLE_MESSAGE,
  CONTACT_ADVANCE_MESSAGE,
  isChargeOverSettleViolation,
  isContactAdvanceViolation,
} from "@/lib/contact-settle-guards";
import { settleContactCharges, SettleError } from "@/lib/contact-settle";

// A settle writes a chain of dependent rows and each one is a round-trip to
// a remote database. The platform default cuts the function off well before
// the transaction's own budget, which surfaced as a bare 500.
export const maxDuration = 30;

function err(e: unknown) {
  if (e instanceof WorkspaceAccessError || e instanceof SettleError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  if (isChargeOverSettleViolation(e)) {
    return NextResponse.json({ error: CHARGE_OVERSETTLE_MESSAGE }, { status: 409 });
  }
  if (isContactAdvanceViolation(e)) {
    return NextResponse.json({ error: CONTACT_ADVANCE_MESSAGE }, { status: 409 });
  }
  console.error("[contact-bulk-settle]", e);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

/**
 * Bulk-settle a contact's outstanding charges, with the money that arrives
 * driving the allocation. The rows it writes — and why — are described on
 * settleContactCharges, shared with the bank-alert flow.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireWorkspace("members", "write");
    const session = await auth();
    const { id: contactId } = await context.params;
    const body = await request.json();
    const parsed = contactBulkSettleSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0].message },
        { status: 400 },
      );
    }
    const result = await settleContactCharges(ctx, session, contactId, parsed.data);
    return NextResponse.json({
      transactionId: result.transactionId,
      totalSettled: result.totalSettled,
      leftover: result.leftover,
    });
  } catch (e) {
    return err(e);
  }
}
