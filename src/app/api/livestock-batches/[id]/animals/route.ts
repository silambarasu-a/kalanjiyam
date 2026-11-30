import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { auth } from "@/lib/auth";
import { livestockAnimalAddSchema } from "@/lib/validators-domain";
import { resolveLivestockCategoryId } from "@/lib/livestock-category";
import { LivestockError, recordHeadEvent, resolvePaySource } from "@/lib/livestock-head";

function err(e: unknown) {
  if (e instanceof LivestockError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  if (e instanceof WorkspaceAccessError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  console.error("[animals]", e);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

async function loadBatch(id: string, workspaceId: string) {
  const batch = await prisma.livestockBatch.findUnique({
    where: { id },
    include: { livestock: { select: { workspaceId: true } } },
  });
  if (!batch || batch.livestock.workspaceId !== workspaceId) return null;
  return batch;
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireWorkspace("livestock", "read");
    const { id } = await context.params;
    const batch = await loadBatch(id, ctx.workspaceId);
    if (!batch) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const rows = await prisma.livestockAnimal.findMany({
      where: { batchId: id },
      orderBy: [{ active: "desc" }, { tagNumber: "asc" }],
    });
    return NextResponse.json({
      animals: rows.map((a) => ({
        id: a.id,
        tagNumber: a.tagNumber,
        name: a.name,
        sex: a.sex,
        dob: a.dob?.toISOString() ?? null,
        breed: a.breed,
        color: a.color,
        notes: a.notes,
        active: a.active,
      })),
    });
  } catch (e) {
    return err(e);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireWorkspace("livestock", "write");
    const session = await auth();
    const { id } = await context.params;
    const batch = await loadBatch(id, ctx.workspaceId);
    if (!batch) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const body = await request.json();
    const parsed = livestockAnimalAddSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0].message },
        { status: 400 },
      );
    }
    const d = parsed.data;

    // Tagging one of the head already counted only works while some of the
    // head has no tag yet; otherwise the animal is new and the count rises.
    if (d.joined === "COUNTED") {
      const tagged = await prisma.livestockAnimal.count({ where: { batchId: id, active: true } });
      if (tagged >= batch.currentCount) {
        return NextResponse.json(
          {
            error:
              batch.currentCount === 0
                ? "The head count is 0 — say whether it was born here or bought, so it's counted."
                : `All ${batch.currentCount} head already have tags — say whether this one was born here or bought, so it's counted.`,
          },
          { status: 400 },
        );
      }
    }
    const price = d.joined === "PURCHASE" ? (d.price ?? 0) : 0;
    const pay =
      price > 0
        ? await resolvePaySource(session, ctx.workspaceId, d.accountId, d.cardId)
        : { accountId: null, cardId: null };
    if (price > 0 && !pay.accountId) {
      return NextResponse.json({ error: "Pick the account it was paid from." }, { status: 400 });
    }
    const joinedOn = d.joinedOn || (d.joined === "BIRTH" ? d.dob : null) || new Date().toISOString().slice(0, 10);
    const label = `#${d.tagNumber}${d.name ? ` ${d.name}` : ""}`;
    const categoryId =
      d.joined === "PURCHASE" && price > 0
        ? await resolveLivestockCategoryId(ctx.workspaceId, "PURCHASE")
        : null;

    try {
      const row = await prisma.$transaction(async (tx) => {
        const animal = await tx.livestockAnimal.create({
          data: {
            batchId: id,
            tagNumber: d.tagNumber,
            name: d.name ?? null,
            sex: d.sex,
            dob: d.dob ? new Date(d.dob) : null,
            breed: d.breed ?? null,
            color: d.color ?? null,
            notes: d.notes ?? null,
          },
        });
        if (d.joined !== "COUNTED") {
          await recordHeadEvent(tx, {
            workspaceId: ctx.workspaceId,
            userId: ctx.userId,
            batchId: id,
            eventType: d.joined,
            date: new Date(joinedOn),
            count: 1,
            unitValue: d.joined === "PURCHASE" ? price : null,
            notes: label,
            accountId: pay.accountId,
            cardId: pay.cardId,
            categoryId,
          });
        }
        return animal;
      });
      return NextResponse.json({ id: row.id });
    } catch (e) {
      if (e instanceof Error && e.message.includes("Unique constraint")) {
        return NextResponse.json(
          { error: `Tag "${d.tagNumber}" is already used in this batch` },
          { status: 409 },
        );
      }
      throw e;
    }
  } catch (e) {
    return err(e);
  }
}
