import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { livestockEventCreateSchema } from "@/lib/validators-domain";
import { resolveLivestockCategoryId } from "@/lib/livestock-category";
import { LivestockError, recordHeadEvent, resolvePaySource } from "@/lib/livestock-head";

function err(e: unknown) {
  if (e instanceof LivestockError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  if (e instanceof WorkspaceAccessError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  console.error("[livestock-events]", e);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireWorkspace("livestock", "write");
    const session = await auth();
    const { id } = await context.params;

    const body = await request.json();
    const parsed = livestockEventCreateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
    }
    const data = parsed.data;

    const batch = await prisma.livestockBatch.findUnique({
      where: { id },
      include: { livestock: { select: { workspaceId: true } } },
    });
    if (!batch || batch.livestock.workspaceId !== ctx.workspaceId) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const pay = await resolvePaySource(session, ctx.workspaceId, data.accountId, data.cardId);

    const isFinancial = data.eventType === "PURCHASE" || data.eventType === "SALE";
    const totalAmount =
      data.unitValue != null ? Number((data.unitValue * data.count).toFixed(2)) : 0;
    // A free animal (a gift, a ₹0 transfer between batches) moves no money,
    // so it needs no account.
    if (isFinancial && totalAmount > 0 && !pay.accountId) {
      return NextResponse.json(
        { error: "Pick an account or card for purchase/sale" },
        { status: 400 }
      );
    }

    if (data.eventType === "DEATH" && data.count > batch.currentCount) {
      return NextResponse.json(
        { error: `Only ${batch.currentCount} animals in this batch` },
        { status: 400 }
      );
    }
    if (data.eventType === "SALE" && data.count > batch.currentCount) {
      return NextResponse.json(
        { error: `Only ${batch.currentCount} animals available to sell` },
        { status: 400 }
      );
    }

    // Look up the right category so the transaction shows up bucketed
    // correctly on the cashflow / agri-income reports. Null is tolerated
    // when the seed is missing (event still succeeds, txn just gets
    // "Uncategorised").
    const categoryId = isFinancial
      ? await resolveLivestockCategoryId(ctx.workspaceId, data.eventType)
      : null;

    const created = await prisma.$transaction((tx) =>
      recordHeadEvent(tx, {
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        batchId: id,
        eventType: data.eventType,
        date: new Date(data.date),
        count: data.count,
        unitValue: data.unitValue ?? null,
        avgWeightKg: data.avgWeightKg ?? null,
        totalWeightKg: data.totalWeightKg ?? null,
        notes: data.notes,
        accountId: pay.accountId,
        cardId: pay.cardId,
        categoryId,
      }),
    );

    return NextResponse.json({ id: created.id });
  } catch (e) {
    return err(e);
  }
}
