import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { canAccessRecord, checkRoutePermission, type Feature } from "@/lib/permissions";

export class WorkspaceAccessError extends Error {
  constructor(
    public status: 400 | 401 | 403 | 404,
    message: string
  ) {
    super(message);
    this.name = "WorkspaceAccessError";
  }
}

export type WorkspaceContext = {
  userId: string;
  workspaceId: string;
  role: "OWNER" | "ADMIN" | "MEMBER" | "SUPER_ADMIN";
  ownOnly: boolean;
  /**
   * Whether this workspace runs a farm. Farm-feature routes are already
   * 403'd by the permission check above, so this is for the routes that
   * legitimately carry a NON-farm feature but still surface farm content —
   * categories, transactions, dashboard cashflow, notifications.
   */
  farmEnabled: boolean;
};

export async function requireWorkspace(
  feature: Feature,
  action: "read" | "write"
): Promise<WorkspaceContext> {
  const session = await auth();
  if (!session?.user?.id) throw new WorkspaceAccessError(401, "Not authenticated");
  const workspaceId = session.user.activeWorkspaceId;
  if (!workspaceId) throw new WorkspaceAccessError(403, "No active workspace");

  const { allowed, ownOnly } = checkRoutePermission(session, feature, action);
  if (!allowed) throw new WorkspaceAccessError(403, "Forbidden");

  return {
    userId: session.user.id,
    workspaceId,
    role: (session.user.role ?? "MEMBER") as WorkspaceContext["role"],
    ownOnly,
    farmEnabled: session.user.farmEnabled !== false,
  };
}

/**
 * Verify every userId belongs to a member of the given workspace. Use this
 * before accepting client-supplied `ownerUserId` / `sharedWithUserIds`
 * payloads, to prevent cross-workspace ID injection on records.
 *
 * Throws WorkspaceAccessError(400) on the first ID that isn't a member.
 * Empty / null IDs are skipped.
 */
export async function assertWorkspaceMembers(
  workspaceId: string,
  userIds: ReadonlyArray<string | null | undefined>
): Promise<void> {
  const ids = Array.from(
    new Set(userIds.filter((id): id is string => typeof id === "string" && id.length > 0))
  );
  if (ids.length === 0) return;
  const memberships = await prisma.workspaceMember.findMany({
    where: { workspaceId, userId: { in: ids }, acceptedAt: { not: null } },
    select: { userId: true },
  });
  const found = new Set(memberships.map((m) => m.userId));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new WorkspaceAccessError(400, "User is not a member of this workspace");
  }
}

/**
 * Verify a contact belongs to the given workspace.
 * Throws WorkspaceAccessError(404) when not found / belongs to another
 * workspace.
 */
export async function assertWorkspaceContact(
  workspaceId: string,
  memberId: string | null | undefined
): Promise<void> {
  if (!memberId) return;
  const fm = await prisma.contact.findUnique({
    where: { id: memberId },
    select: { workspaceId: true },
  });
  if (!fm || fm.workspaceId !== workspaceId) {
    throw new WorkspaceAccessError(404, "Contact not found");
  }
}

type AccessSession = Parameters<typeof canAccessRecord>[0];

/**
 * Verify an account id taken from a request is this workspace's and — given
 * the session — one the caller may use. Balances are summed by accountId
 * alone, so a foreign id would move another workspace's money.
 * Throws WorkspaceAccessError(404 / 403).
 */
export async function assertWorkspaceAccount(
  workspaceId: string,
  accountId: string | null | undefined,
  session?: AccessSession,
): Promise<void> {
  if (!accountId) return;
  const a = await prisma.account.findUnique({
    where: { id: accountId },
    select: { workspaceId: true, ownerUserId: true, sharedWithUserIds: true },
  });
  if (!a || a.workspaceId !== workspaceId) throw new WorkspaceAccessError(404, "Account not found");
  if (session && !canAccessRecord(session, a)) throw new WorkspaceAccessError(403, "Forbidden");
}

/**
 * Verify a card id taken from a request is this workspace's and — given the
 * session — one the caller may use. Returns the card's own account (null for
 * a debit card without one).
 */
export async function assertWorkspaceCard(
  workspaceId: string,
  cardId: string,
  session?: AccessSession,
): Promise<{ accountId: string | null; kind: "CREDIT" | "DEBIT" }> {
  const c = await prisma.card.findUnique({
    where: { id: cardId },
    select: { workspaceId: true, accountId: true, kind: true, ownerUserId: true, sharedWithUserIds: true },
  });
  if (!c || c.workspaceId !== workspaceId) throw new WorkspaceAccessError(404, "Card not found");
  if (session && !canAccessRecord(session, c)) throw new WorkspaceAccessError(403, "Forbidden");
  return { accountId: c.accountId, kind: c.kind };
}

type ScopedKind =
  | "category"
  | "vehicle"
  | "loan"
  | "worker"
  | "cropBatch"
  | "livestockBatch"
  | "livestockAnimal"
  | "insuranceClaim"
  | "event"
  | "livestockContract"
  | "land"
  | "contact"
  | "hospital"
  | "medicalRecord";

const SCOPED: Record<ScopedKind, { label: string; owner: (id: string) => Promise<string | null | undefined> }> = {
  // Seeded categories are global (workspaceId null) and shared by all.
  category: {
    label: "Category",
    owner: async (id) => {
      const c = await prisma.category.findUnique({ where: { id }, select: { workspaceId: true } });
      return c ? (c.workspaceId ?? "*") : undefined;
    },
  },
  vehicle: { label: "Vehicle", owner: async (id) => (await prisma.vehicle.findUnique({ where: { id }, select: { workspaceId: true } }))?.workspaceId },
  loan: { label: "Loan", owner: async (id) => (await prisma.loan.findUnique({ where: { id }, select: { workspaceId: true } }))?.workspaceId },
  worker: { label: "Worker", owner: async (id) => (await prisma.worker.findUnique({ where: { id }, select: { workspaceId: true } }))?.workspaceId },
  cropBatch: {
    label: "Crop batch",
    owner: async (id) =>
      (await prisma.cropBatch.findUnique({ where: { id }, select: { crop: { select: { workspaceId: true } } } }))?.crop.workspaceId,
  },
  livestockBatch: {
    label: "Livestock batch",
    owner: async (id) =>
      (await prisma.livestockBatch.findUnique({ where: { id }, select: { livestock: { select: { workspaceId: true } } } }))
        ?.livestock.workspaceId,
  },
  livestockAnimal: {
    label: "Animal",
    owner: async (id) =>
      (
        await prisma.livestockAnimal.findUnique({
          where: { id },
          select: { batch: { select: { livestock: { select: { workspaceId: true } } } } },
        })
      )?.batch.livestock.workspaceId,
  },
  insuranceClaim: {
    label: "Claim",
    owner: async (id) => (await prisma.insuranceClaim.findUnique({ where: { id }, select: { workspaceId: true } }))?.workspaceId,
  },
  event: { label: "Event", owner: async (id) => (await prisma.event.findUnique({ where: { id }, select: { workspaceId: true } }))?.workspaceId },
  livestockContract: {
    label: "Contract",
    owner: async (id) => (await prisma.livestockContract.findUnique({ where: { id }, select: { workspaceId: true } }))?.workspaceId,
  },
  land: { label: "Land", owner: async (id) => (await prisma.land.findUnique({ where: { id }, select: { workspaceId: true } }))?.workspaceId },
  contact: { label: "Contact", owner: async (id) => (await prisma.contact.findUnique({ where: { id }, select: { workspaceId: true } }))?.workspaceId },
  hospital: { label: "Hospital", owner: async (id) => (await prisma.hospital.findUnique({ where: { id }, select: { workspaceId: true } }))?.workspaceId },
  medicalRecord: {
    label: "Medical record",
    owner: async (id) => (await prisma.medicalRecord.findUnique({ where: { id }, select: { workspaceId: true } }))?.workspaceId,
  },
};

/**
 * Verify every record id a request links to is this workspace's (a
 * category may also be a shared global one). Null / missing ids are
 * skipped. Throws WorkspaceAccessError(404) naming the first that isn't.
 */
export async function assertWorkspaceRecords(
  workspaceId: string,
  ids: Partial<Record<ScopedKind, string | null | undefined>>,
): Promise<void> {
  const entries = (Object.entries(ids) as Array<[ScopedKind, string | null | undefined]>).filter(
    (e): e is [ScopedKind, string] => typeof e[1] === "string" && e[1].length > 0,
  );
  const owners = await Promise.all(entries.map(([k, id]) => SCOPED[k].owner(id)));
  entries.forEach(([k], i) => {
    const o = owners[i];
    if (o !== workspaceId && !(k === "category" && o === "*")) {
      throw new WorkspaceAccessError(404, `${SCOPED[k].label} not found`);
    }
  });
}
