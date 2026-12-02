import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { visibilityFilter } from "@/lib/permissions";
import { transferCreateSchema } from "@/lib/validators-domain";
import { BrokerageError } from "@/lib/brokerage-wallet";
import { createTransfer, TransferError } from "@/lib/transfer-service";

function err(e: unknown) {
  if (e instanceof WorkspaceAccessError || e instanceof BrokerageError || e instanceof TransferError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  console.error("[transfers]", e);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

export async function GET(request: Request) {
  try {
    const ctx = await requireWorkspace("transfers", "read");
    const session = await auth();
    const url = new URL(request.url);
    const contactId = url.searchParams.get("contact");
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    const limitParam = Number(url.searchParams.get("limit") ?? "50");
    const limit = Math.min(Math.max(limitParam, 1), 200);
    const offsetParam = Number(url.searchParams.get("offset") ?? "0");
    const offset = Math.max(0, Number.isFinite(offsetParam) ? offsetParam : 0);

    const where: Record<string, unknown> = { workspaceId: ctx.workspaceId };
    if (from || to) {
      const range: { gte?: Date; lte?: Date } = {};
      if (from) range.gte = new Date(from);
      if (to) {
        const end = new Date(to);
        end.setUTCHours(23, 59, 59, 999);
        range.lte = end;
      }
      where.date = range;
    }
    const andClauses: Record<string, unknown>[] = [];
    if (ctx.ownOnly) {
      const ownAccountIds = await prisma.account
        .findMany({
          where: {
            workspaceId: ctx.workspaceId,
            ...visibilityFilter(session, true),
          },
          select: { id: true },
        })
        .then((r) => r.map((a) => a.id));
      andClauses.push({
        OR: [
          { userId: ctx.userId },
          { fromAccountId: { in: ownAccountIds } },
          { toAccountId: { in: ownAccountIds } },
        ],
      });
    }
    if (contactId) {
      // Verify the contact belongs to this workspace before applying the
      // filter — prevents cross-workspace ID probing via the query string.
      const contact = await prisma.contact.findUnique({
        where: { id: contactId },
        select: { workspaceId: true },
      });
      if (!contact || contact.workspaceId !== ctx.workspaceId) {
        return NextResponse.json({ error: "Contact not found" }, { status: 404 });
      }
      andClauses.push({
        OR: [{ fromContactId: contactId }, { toContactId: contactId }],
      });
    }
    if (andClauses.length > 0) where.AND = andClauses;

    const [transfers, totalCount] = await Promise.all([
      prisma.transfer.findMany({
        where,
        orderBy: { date: "desc" },
        skip: offset,
        take: limit,
        include: {
          fromAccount: { select: { id: true, name: true, kind: true } },
          fromContact: { select: { id: true, name: true } },
          toAccount: { select: { id: true, name: true, kind: true } },
          toContact: { select: { id: true, name: true } },
        },
      }),
      prisma.transfer.count({ where }),
    ]);

    return NextResponse.json({
      transfers: transfers.map((t) => ({
        id: t.id,
        amount: Number(t.amount),
        date: t.date.toISOString(),
        notes: t.notes,
        // Each side is exactly one of account or member — clients render
        // whichever is populated.
        fromAccount: t.fromAccount,
        fromContact: t.fromContact,
        toAccount: t.toAccount,
        toContact: t.toContact,
        // Currency conversion, when one side is a foreign-currency
        // brokerage wallet. `amount` above is the INR side; `fx.amount`
        // is what the wallet saw.
        fx:
          t.fxAmount == null
            ? null
            : {
                currency: t.fxCurrency,
                amount: Number(t.fxAmount),
                rate: t.fxRate == null ? null : Number(t.fxRate),
                cgst: Number(t.cgst ?? 0),
                sgst: Number(t.sgst ?? 0),
              },
        // Card bill payments: points / cashback that paid part of the bill
        // on top of `amount` (credited to the card as income).
        rewardAmount: t.rewardAmount == null ? null : Number(t.rewardAmount),
      })),
      pagination: { total: totalCount, offset, limit },
    });
  } catch (e) {
    return err(e);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireWorkspace("transfers", "write");
    const session = await auth();
    const body = await request.json();
    const parsed = transferCreateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
    }
    // The rows a transfer writes (legs, contact charges, a card statement
    // tag, a conversion's GST) live in createTransfer, shared with the
    // bank-alert flow.
    const transfer = await createTransfer(ctx, session, parsed.data);
    return NextResponse.json({ id: transfer.id });
  } catch (e) {
    return err(e);
  }
}
