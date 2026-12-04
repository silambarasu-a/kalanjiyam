import type { Prisma } from "@/generated/prisma/client";
import { hospitalKindFromName, type HospitalKind } from "@/lib/medical";

/** The client or the transaction the caller is inside (a PrismaClient passes as a TransactionClient). */
type Db = Prisma.TransactionClient;

/**
 * The workspace's hospital of this name — spelt any way — or a new one.
 * Every place that takes a hospital by name goes through here, so one
 * hospital never exists twice.
 */
export async function findOrCreateHospital(
  db: Db,
  workspaceId: string,
  input: { name: string; kind?: HospitalKind | null },
): Promise<{ id: string; name: string; kind: HospitalKind; created: boolean }> {
  const name = input.name.replace(/\s+/g, " ").trim();
  const existing = await db.hospital.findFirst({
    where: { workspaceId, name: { equals: name, mode: "insensitive" } },
    select: { id: true, name: true, kind: true },
  });
  if (existing) return { ...existing, created: false };
  try {
    const row = await db.hospital.create({
      data: { workspaceId, name, kind: input.kind ?? hospitalKindFromName(name) },
      select: { id: true, name: true, kind: true },
    });
    return { ...row, created: true };
  } catch (e) {
    // Two requests naming the same new hospital at once: take the one that won.
    if ((e as { code?: string }).code !== "P2002") throw e;
    const row = await db.hospital.findFirstOrThrow({
      where: { workspaceId, name: { equals: name, mode: "insensitive" } },
      select: { id: true, name: true, kind: true },
    });
    return { ...row, created: false };
  }
}
