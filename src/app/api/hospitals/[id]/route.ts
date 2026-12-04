import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { hospitalUpdateSchema } from "@/lib/validators-domain";

function err(e: unknown) {
  if (e instanceof WorkspaceAccessError) return NextResponse.json({ error: e.message }, { status: e.status });
  console.error("[hospitals/:id]", e);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireWorkspace("medical", "write");
    const { id } = await context.params;
    const existing = await prisma.hospital.findUnique({ where: { id } });
    if (!existing || existing.workspaceId !== ctx.workspaceId) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const parsed = hospitalUpdateSchema.safeParse(await request.json());
    if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
    const data = parsed.data;
    const name = data.name?.replace(/\s+/g, " ").trim();
    if (name && name.toLowerCase() !== existing.name.toLowerCase()) {
      const clash = await prisma.hospital.findFirst({
        where: { workspaceId: ctx.workspaceId, id: { not: id }, name: { equals: name, mode: "insensitive" } },
        select: { id: true },
      });
      if (clash) return NextResponse.json({ error: "A hospital with that name already exists" }, { status: 409 });
    }
    const updated = await prisma.hospital.update({
      where: { id },
      data: {
        name: name ?? existing.name,
        kind: data.kind ?? existing.kind,
        city: data.city === undefined ? existing.city : data.city,
        phone: data.phone === undefined ? existing.phone : data.phone,
        notes: data.notes === undefined ? existing.notes : data.notes,
      },
    });
    return NextResponse.json({ id: updated.id });
  } catch (e) {
    return err(e);
  }
}

export async function DELETE(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireWorkspace("medical", "write");
    const { id } = await context.params;
    const existing = await prisma.hospital.findUnique({
      where: { id },
      include: { _count: { select: { records: true } } },
    });
    if (!existing || existing.workspaceId !== ctx.workspaceId) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (existing._count.records > 0) {
      return NextResponse.json(
        { error: `${existing.name} has ${existing._count.records} record${existing._count.records === 1 ? "" : "s"} — move or delete them first.` },
        { status: 409 },
      );
    }
    await prisma.hospital.delete({ where: { id } });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return err(e);
  }
}
