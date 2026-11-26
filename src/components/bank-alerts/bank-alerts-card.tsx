"use client";

import { useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { Check, Copy, Laptop, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fetcher } from "@/lib/swr-fetcher";
import { cn } from "@/lib/utils";

type Alert = {
  id: string;
  status: "PENDING" | "RECORDED" | "SKIPPED" | "IGNORED" | "DUPLICATE" | "UNPARSED";
  direction: "DEBIT" | "CREDIT" | null;
  amount: number | null;
  source: string;
  target: string | null;
  counterparty: string | null;
  subject: string;
  note: string | null;
  occurredOn: string | null;
  receivedAt: string;
  transactionId: string | null;
};

type Data = {
  telegramConfigured: boolean;
  botUsername: string | null;
  connection: {
    linked: boolean;
    telegramUsername: string | null;
    hasToken: boolean;
    tokenHint: string | null;
    lastIngestAt: string | null;
    linkPending: boolean;
  } | null;
  counts: Partial<Record<Alert["status"], number>>;
  alerts: Alert[];
};

const STATUS_LABEL: Record<Alert["status"], string> = {
  PENDING: "Waiting for reply",
  RECORDED: "Recorded",
  SKIPPED: "Skipped",
  IGNORED: "Ignored",
  DUPLICATE: "Already recorded?",
  UNPARSED: "Couldn't read",
};

const STATUS_TONE: Record<Alert["status"], string> = {
  PENDING: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  RECORDED: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  SKIPPED: "bg-muted text-muted-foreground",
  IGNORED: "bg-muted text-muted-foreground",
  DUPLICATE: "bg-sky-500/10 text-sky-700 dark:text-sky-400",
  UNPARSED: "bg-rose-500/10 text-rose-700 dark:text-rose-400",
};

function money(n: number) {
  return `₹${n.toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function when(iso: string) {
  return new Date(iso).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  });
}

async function post(url: string, body: unknown, method = "POST") {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? "Request failed");
  return json;
}

export function BankAlertsCard() {
  const [linkUrl, setLinkUrl] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const { data, mutate, error } = useSWR<Data>("/api/bank-alerts", fetcher, {
    // While a /start code is out, poll so the card flips to "Connected"
    // as soon as the bot sees it.
    refreshInterval: (latest) => (latest?.connection?.linkPending ? 3000 : 0),
  });

  if (error) return null; // no transactions:write → the feature isn't theirs to set up
  if (!data) return null;

  const conn = data.connection;

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    try {
      await fn();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setBusy(null);
    }
  }

  const connect = () =>
    run("link", async () => {
      const r = await post("/api/bank-alerts", { action: "link" });
      setLinkUrl(r.url);
      window.open(r.url, "_blank", "noopener");
      await mutate();
    });

  const disconnect = () =>
    run("disconnect", async () => {
      await post("/api/bank-alerts", { action: "disconnect" });
      setLinkUrl(null);
      toast.success("Telegram disconnected");
      await mutate();
    });

  const newToken = () =>
    run("token", async () => {
      if (conn?.hasToken && !confirm("Replace the current agent token? The Mac agent stops working until you install the new one.")) return;
      const r = await post("/api/bank-alerts", { action: "rotate-token" });
      setToken(r.token);
      setCopied(false);
      await mutate();
    });

  const revoke = () =>
    run("revoke", async () => {
      if (!confirm("Revoke the agent token? The Mac agent will stop sending alerts.")) return;
      await post("/api/bank-alerts", { action: "revoke-token" });
      setToken(null);
      await mutate();
    });

  const act = (id: string, action: "skip" | "resend") =>
    run(`${action}:${id}`, async () => {
      await post(`/api/bank-alerts/${id}`, { action }, "PATCH");
      toast.success(action === "skip" ? "Skipped" : "Sent to Telegram again");
      await mutate();
    });

  const open = data.alerts.filter((a) => a.status === "PENDING" || a.status === "DUPLICATE" || a.status === "UNPARSED");
  const recent = data.alerts.filter((a) => !open.includes(a)).slice(0, 8);

  return (
    <section className="rounded-2xl border bg-card p-6 space-y-5">
      <div>
        <h2 className="text-base font-semibold">Bank alerts on Telegram</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          Your Mac reads bank alert emails in Apple Mail and sends each debit or credit here. The bot
          posts it to Telegram; reply with <code className="rounded bg-muted px-1">title | description | members</code>{" "}
          and the transaction is recorded. Nothing is recorded until you reply.
        </p>
      </div>

      {/* 1 · Telegram */}
      <div className="space-y-2">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Send className="h-4 w-4" /> Telegram
        </div>
        {!data.telegramConfigured || !data.botUsername ? (
          <p className="text-xs text-muted-foreground">
            The server has no bot yet — set <code>TELEGRAM_BOT_TOKEN</code>, <code>TELEGRAM_BOT_USERNAME</code> and{" "}
            <code>TELEGRAM_WEBHOOK_SECRET</code>, then register the webhook (see <code>tools/mail-agent/README.md</code>).
          </p>
        ) : conn?.linked ? (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
              <Check className="h-4 w-4" /> Connected{conn.telegramUsername ? ` as ${conn.telegramUsername}` : ""}
            </span>
            <Button size="sm" variant="outline" onClick={disconnect} disabled={busy !== null}>
              Disconnect
            </Button>
          </div>
        ) : (
          <div className="space-y-2">
            <Button size="sm" onClick={connect} disabled={busy !== null}>
              Connect Telegram
            </Button>
            {conn?.linkPending && linkUrl && (
              <p className="text-xs text-muted-foreground">
                Waiting for you to tap <b>Start</b> in Telegram…{" "}
                <a href={linkUrl} target="_blank" rel="noreferrer" className="underline">
                  Open @{data.botUsername}
                </a>{" "}
                (the link works for 15 minutes).
              </p>
            )}
          </div>
        )}
      </div>

      {/* 2 · Mac agent */}
      <div className="space-y-2">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Laptop className="h-4 w-4" /> Mac mail agent
        </div>
        <p className="text-xs text-muted-foreground">
          {conn?.hasToken
            ? `Token ••••${conn.tokenHint ?? ""} · ${conn.lastIngestAt ? `last alert received ${when(conn.lastIngestAt)}` : "no alerts received yet"}`
            : "Generate a token, then install the agent with it on the Mac that runs Apple Mail."}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant={conn?.hasToken ? "outline" : "default"} onClick={newToken} disabled={busy !== null}>
            {conn?.hasToken ? "New token" : "Generate token"}
          </Button>
          {conn?.hasToken && (
            <Button size="sm" variant="ghost" onClick={revoke} disabled={busy !== null}>
              Revoke
            </Button>
          )}
        </div>
        {token && (
          <div className="space-y-2 rounded-md border bg-muted/40 p-3">
            <p className="text-xs">Copy it now — it isn&apos;t shown again. On the Mac, from the repo:</p>
            <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-background p-2 text-[11px]">
              {`tools/mail-agent/install.sh --url ${window.location.origin} --token ${token}`}
            </pre>
            <Button
              size="sm"
              variant="outline"
              onClick={async () => {
                await navigator.clipboard.writeText(
                  `tools/mail-agent/install.sh --url ${window.location.origin} --token ${token}`,
                );
                setCopied(true);
              }}
            >
              {copied ? <Check className="mr-1 h-3.5 w-3.5" /> : <Copy className="mr-1 h-3.5 w-3.5" />}
              {copied ? "Copied" : "Copy command"}
            </Button>
          </div>
        )}
      </div>

      {/* 3 · Alerts */}
      {(open.length > 0 || recent.length > 0) && (
        <div className="space-y-2">
          <div className="text-sm font-medium">
            {open.length > 0 ? `Needs a look (${open.length})` : "Recent alerts"}
          </div>
          <ul className="divide-y rounded-md border">
            {[...open, ...recent].map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                <span
                  className={cn(
                    "font-medium tabular-nums",
                    a.direction === "CREDIT" ? "text-emerald-600 dark:text-emerald-400" : "",
                  )}
                >
                  {a.amount == null ? "—" : `${a.direction === "CREDIT" ? "+" : "−"}${money(a.amount)}`}
                </span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {a.status === "UNPARSED" ? a.subject : `${a.counterparty ?? a.source}${a.target ? ` · ${a.target}` : ""}`}
                  <span className="ml-2 text-xs">{when(a.receivedAt)}</span>
                  {a.note && a.status === "DUPLICATE" && <span className="block text-xs">{a.note}</span>}
                </span>
                <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide", STATUS_TONE[a.status])}>
                  {STATUS_LABEL[a.status]}
                </span>
                {(a.status === "PENDING" || a.status === "DUPLICATE" || a.status === "UNPARSED") && (
                  <span className="flex gap-1">
                    {a.status !== "UNPARSED" && conn?.linked && (
                      <Button size="sm" variant="ghost" onClick={() => act(a.id, "resend")} disabled={busy !== null}>
                        Resend
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => act(a.id, "skip")} disabled={busy !== null}>
                      Skip
                    </Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
