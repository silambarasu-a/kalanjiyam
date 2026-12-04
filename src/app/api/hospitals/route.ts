import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { hospitalCreateSchema } from "@/lib/validators-domain";
import { findOrCreateHospital } from "@/lib/medical-server";

function err(e: unknown) {
  if (e instanceof WorkspaceAccessError) return NextResponse.json({ error: e.message }, { status: e.status });
  console.error("[hospitals]", e);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

/** GET /api/hospitals — the workspace's hospitals, clinics, labs and pharmacies, with how often each was visited. */
export async function GET() {
  try {
    const ctx = await requireWorkspace("medical", "read");
    const rows = await prisma.hospital.findMany({
      where: { workspaceId: ctx.workspaceId },
      orderBy: { name: "asc" },
      include: {
        _count: { select: { records: true } },
        records: { orderBy: { occurredAt: "desc" }, take: 1, select: { occurredAt: true } },
      },
    });
    return NextResponse.json({
      hospitals: rows.map((h) => ({
        id: h.id,
        name: h.name,
        kind: h.kind,
        city: h.city,
        phone: h.phone,
        notes: h.notes,
        recordCount: h._count.records,
        lastVisitAt: h.records[0]?.occurredAt.toISOString() ?? null,
      })),
    });
  } catch (e) {
    return err(e);
  }
}

/**
 * POST /api/hospitals — add a hospital. One already named so (spelt any
 * way) is returned instead of a second copy, with `created: false`.
 */
export async function POST(request: Request) {
  try {
    const ctx = await requireWorkspace("medical", "write");
    const parsed = hospitalCreateSchema.safeParse(await request.json());
    if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
    const data = parsed.data;
    const h = await findOrCreateHospital(prisma, ctx.workspaceId, { name: data.name, kind: data.kind });
    if (h.created && (data.city || data.phone || data.notes)) {
      await prisma.hospital.update({
        where: { id: h.id },
        data: { city: data.city ?? null, phone: data.phone ?? null, notes: data.notes ?? null },
      });
    }
    return NextResponse.json({ id: h.id, name: h.name, kind: h.kind, created: h.created }, { status: h.created ? 201 : 200 });
  } catch (e) {
    return err(e);
  }
}
