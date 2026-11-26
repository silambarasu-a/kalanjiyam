import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireWorkspace, WorkspaceAccessError } from "@/lib/workspace";
import { BankAlertStatus } from "@/generated/prisma/client";
import { describeSource, type BankCode, type Instrument } from "@/lib/bank-alerts/parse";
import {
  hashSecret,
  LINK_CODE_TTL_MINUTES,
  newIngestToken,
  newLinkCode,
} from "@/lib/bank-alerts/service";
import { telegramConfigured } from "@/lib/bank-alerts/telegram";

function err(e: unknown) {
  if (e instanceof WorkspaceAccessError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  console.error("[bank-alerts]", e);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}

const botUsername = () => process.env.TELEGRAM_BOT_USERNAME?.replace(/^@/, "") || null;

/**
 * GET /api/bank-alerts — the signed-in user's connection for the active
 * workspace, plus the alerts that need a look (everything but IGNORED).
 */
export async function GET() {
  try {
    const ctx = await requireWorkspace("transactions", "write");
    const conn = await prisma.bankAlertConnection.findUnique({
      where: { workspaceId_userId: { workspaceId: ctx.workspaceId, userId: ctx.userId } },
    });
    const alerts = conn
      ? await prisma.bankAlert.findMany({
          where: { connectionId: conn.id, status: { not: BankAlertStatus.IGNORED } },
          orderBy: { receivedAt: "desc" },
          take: 40,
          include: { account: { select: { name: true } }, card: { select: { name: true } } },
        })
      : [];
    const counts = conn
      ? await prisma.bankAlert.groupBy({
          by: ["status"],
          where: { connectionId: conn.id },
          _count: true,
        })
      : [];
    return NextResponse.json({
      telegramConfigured: telegramConfigured(),
      botUsername: botUsername(),
      connection: conn
        ? {
            linked: !!conn.telegramChatId,
            telegramUsername: conn.telegramUsername,
            hasToken: !!conn.ingestTokenHash,
            tokenHint: conn.ingestTokenHint,
            lastIngestAt: conn.lastIngestAt?.toISOString() ?? null,
            linkPending:
              !!conn.linkCode && !!conn.linkCodeExpiresAt && conn.linkCodeExpiresAt > new Date(),
          }
        : null,
      counts: Object.fromEntries(counts.map((c) => [c.status, c._count])),
      alerts: alerts.map((a) => ({
        id: a.id,
        status: a.status,
        direction: a.direction,
        amount: a.amount == null ? null : Number(a.amount),
        source: a.bank
          ? describeSource({ bank: a.bank as BankCode, instrument: a.instrument as Instrument, last4: a.last4 })
          : a.sender,
        target: a.card?.name ?? a.account?.name ?? null,
        counterparty: a.counterparty,
        subject: a.subject,
        note: a.note,
        occurredOn: a.occurredOn?.toISOString() ?? null,
        receivedAt: a.receivedAt.toISOString(),
        transactionId: a.transactionId,
      })),
    });
  } catch (e) {
    return err(e);
  }
}

const actionSchema = z.object({
  action: z.enum(["link", "rotate-token", "revoke-token", "disconnect"]),
});

/**
 * POST /api/bank-alerts { action }
 *   link          → a one-time code for the bot's /start, valid 15 minutes
 *   rotate-token  → a new agent token, returned once (only its hash is kept)
 *   revoke-token  → the agent can no longer post
 *   disconnect    → unlink the Telegram chat
 */
export async function POST(request: Request) {
  try {
    const ctx = await requireWorkspace("transactions", "write");
    const parsed = actionSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    const key = { workspaceId_userId: { workspaceId: ctx.workspaceId, userId: ctx.userId } };
    const base = { workspaceId: ctx.workspaceId, userId: ctx.userId };

    switch (parsed.data.action) {
      case "link": {
        const bot = botUsername();
        if (!bot || !telegramConfigured()) {
          return NextResponse.json(
            { error: "The Telegram bot isn't configured on the server yet" },
            { status: 409 },
          );
        }
        const code = newLinkCode();
        const linkCodeExpiresAt = new Date(Date.now() + LINK_CODE_TTL_MINUTES * 60_000);
        await prisma.bankAlertConnection.upsert({
          where: key,
          create: { ...base, linkCode: code, linkCodeExpiresAt },
          update: { linkCode: code, linkCodeExpiresAt },
        });
        return NextResponse.json({ code, url: `https://t.me/${bot}?start=${code}`, expiresAt: linkCodeExpiresAt });
      }
      case "rotate-token": {
        const token = newIngestToken();
        const data = { ingestTokenHash: hashSecret(token), ingestTokenHint: token.slice(-4) };
        await prisma.bankAlertConnection.upsert({ where: key, create: { ...base, ...data }, update: data });
        return NextResponse.json({ token });
      }
      case "revoke-token": {
        await prisma.bankAlertConnection.updateMany({
          where: base,
          data: { ingestTokenHash: null, ingestTokenHint: null },
        });
        return NextResponse.json({ ok: true });
      }
      case "disconnect": {
        await prisma.bankAlertConnection.updateMany({
          where: base,
          data: { telegramChatId: null, telegramUsername: null, linkCode: null, linkCodeExpiresAt: null },
        });
        return NextResponse.json({ ok: true });
      }
    }
  } catch (e) {
    return err(e);
  }
}
