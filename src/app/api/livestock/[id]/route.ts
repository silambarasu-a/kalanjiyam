import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { livestockUpdateSchema } from "@/lib/validators-domain";
import { batchDeleteBlocker, deleteBatches } from "@/lib/livestock-head";

function err(e: unknown) {
  if (e instanceof WorkspaceAccessError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireWorkspace("livestock", "read");
    const { id } = await context.params;
    const livestock = await prisma.livestock.findUnique({ where: { id } });
    if (!livestock || livestock.workspaceId !== ctx.workspaceId) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    return NextResponse.json({
      livestock: {
        id: livestock.id,
        name: livestock.name,
        species: livestock.species,
        description: livestock.description,
        active: livestock.active,
      },
    });
  } catch (e) {
    return err(e);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireWorkspace("livestock", "write");
    const { id } = await context.params;
    const existing = await prisma.livestock.findUnique({ where: { id } });
    if (!existing || existing.workspaceId !== ctx.workspaceId) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const body = await request.json();
    const parsed = livestockUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
    }
    const archiving = parsed.data.active === false && existing.active;
    const { livestock, closed } = await prisma.$transaction(async (tx) => {
      const livestock = await tx.livestock.update({
        where: { id },
        data: {
          name: parsed.data.name ?? existing.name,
          species: parsed.data.species ?? existing.species,
          description: parsed.data.description ?? existing.description,
          active: parsed.data.active ?? existing.active,
        },
      });
      // Archiving puts the whole kind away: its open batches close today,
      // as the batch page's Close does, so they stop showing up as active
      // (head counts, pickers). Restoring leaves them closed.
      const closed = archiving
        ? await tx.livestockBatch.updateMany({
            where: { livestockId: id, active: true },
            data: { active: false, endDate: new Date(new Date().toISOString().slice(0, 10)) },
          })
        : { count: 0 };
      return { livestock, closed: closed.count };
    });
    return NextResponse.json({ id: livestock.id, closedBatches: closed });
  } catch (e) {
    return err(e);
  }
}

/**
 * Delete a livestock kind. With batches under it, `?batches=delete` deletes
 * them too (their money entries stay in Transactions, untagged); without it
 * the request is refused so nothing goes by accident.
 */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireWorkspace("livestock", "write");
    const { id } = await context.params;
    const existing = await prisma.livestock.findUnique({ where: { id } });
    if (!existing || existing.workspaceId !== ctx.workspaceId) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const batches = await prisma.livestockBatch.findMany({
      where: { livestockId: id },
      select: { id: true },
    });
    const withBatches = new URL(request.url).searchParams.get("batches") === "delete";
    if (batches.length > 0 && !withBatches) {
      return NextResponse.json(
        {
          error: `${existing.name} has ${batches.length} batch${batches.length === 1 ? "" : "es"} — delete ${batches.length === 1 ? "it" : "them"} too, or archive ${existing.name} instead.`,
          batchCount: batches.length,
        },
        { status: 409 }
      );
    }
    const batchIds = batches.map((b) => b.id);
    if (batchIds.length > 0) {
      const blocker = await batchDeleteBlocker(batchIds);
      if (blocker) return NextResponse.json({ error: blocker }, { status: 409 });
    }
    await prisma.$transaction(async (tx) => {
      if (batchIds.length > 0) {
        await deleteBatches(tx, { workspaceId: ctx.workspaceId, userId: ctx.userId, batchIds });
      }
      await tx.livestock.delete({ where: { id } });
    });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return err(e);
  }
}
