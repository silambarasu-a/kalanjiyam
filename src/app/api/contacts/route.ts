import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { assertWorkspaceMembers, requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { familyCreateSchema } from "@/lib/validators-domain";

function error(err: unknown) {
  if (err instanceof WorkspaceAccessError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  console.error("[contacts]", err);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

export async function GET() {
  try {
    const ctx = await requireWorkspace("contacts", "read");
    const [members, charges] = await Promise.all([
      prisma.contact.findMany({
        where: { workspaceId: ctx.workspaceId },
        // Every contact picker in the app renders this list in the order it
        // arrives, so this is the one place that pins favorites to the top.
        // Archived contacts still sink below active ones, favorite or not.
        orderBy: [{ active: "desc" }, { favorite: "desc" }, { name: "asc" }],
        include: { user: { select: { id: true, email: true, name: true } } },
      }),
      // One round-trip for all charges in the workspace, then group in
      // memory. Mirrors the per-member ledger API: outstanding excludes
      // WRITTEN_OFF rows; settled counts paid amount on every status.
      prisma.memberCharge.findMany({
        where: { workspaceId: ctx.workspaceId },
        select: {
          beneficiaryContactId: true,
          amount: true,
          settledAmount: true,
          status: true,
          direction: true,
        },
      }),
    ]);

    // Direction-aware totals. The historical `outstanding` field only
    // counted OWED_TO_USER ("they owe me") rows; mixing in USER_OWES
    // ("I owe them" — created by the paidByContact flow) into the same
    // figure misled users into thinking the contact owed them when the
    // reverse was true. We now expose both legs separately and keep
    // `outstanding` semantically tied to OWED_TO_USER for backward
    // compatibility with any external readers.
    type Totals = {
      outstanding: number;
      youOwe: number;
      settled: number;
    };
    const totalsByMember = new Map<string, Totals>();
    for (const c of charges) {
      if (!c.beneficiaryContactId) continue;
      const cur =
        totalsByMember.get(c.beneficiaryContactId) ??
        ({ outstanding: 0, youOwe: 0, settled: 0 } as Totals);
      if (c.status !== "WRITTEN_OFF") {
        const remaining = Number(c.amount) - Number(c.settledAmount);
        if (c.direction === "USER_OWES") {
          cur.youOwe += remaining;
        } else {
          cur.outstanding += remaining;
        }
      }
      cur.settled += Number(c.settledAmount);
      totalsByMember.set(c.beneficiaryContactId, cur);
    }

    return NextResponse.json({
      members: members.map((m) => {
        const t =
          totalsByMember.get(m.id) ??
          ({ outstanding: 0, youOwe: 0, settled: 0 } as Totals);
        return {
          id: m.id,
          name: m.name,
          relationship: m.relationship,
          dob: m.dob?.toISOString() ?? null,
          notes: m.notes,
          active: m.active,
          favorite: m.favorite,
          linkedUser: m.user ? { id: m.user.id, email: m.user.email, name: m.user.name } : null,
          // Advance credit rides alongside the owe/owed pair rather than
          // inside it — it's money parked, not money owed.
          totals: {
            ...t,
            advanceHeld: Number(m.advanceHeld),
            advancePaid: Number(m.advancePaid),
          },
        };
      }),
    });
  } catch (err) {
    return error(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireWorkspace("contacts", "write");
    const body = await request.json();
    const parsed = familyCreateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
    }
    // A contact links only to a member of this workspace — any other user
    // id would show that person's name and email on the contacts list.
    await assertWorkspaceMembers(ctx.workspaceId, [parsed.data.userId]);
    const member = await prisma.contact.create({
      data: {
        workspaceId: ctx.workspaceId,
        name: parsed.data.name,
        relationship: parsed.data.relationship,
        dob: parsed.data.dob ? new Date(parsed.data.dob) : null,
        notes: parsed.data.notes,
        userId: parsed.data.userId ?? null,
        favorite: parsed.data.favorite ?? false,
      },
    });
    return NextResponse.json({ id: member.id });
  } catch (err) {
    return error(err);
  }
}
