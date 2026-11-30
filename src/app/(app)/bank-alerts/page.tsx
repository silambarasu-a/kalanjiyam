"use client";

/**
 * Bank alerts — every bank email the Mac agent sends in, and what became
 * of it. Record one (as an expense, income, transfer or card bill payment),
 * link it to an entry already in the books, skip it, resend it to
 * Telegram, or bring it back; most of that over many alerts at once.
 */
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { ArrowDownLeft, ArrowUpRight, Check, Mail, MoreHorizontal, Repeat, Search, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ListFilterBar,
  PaginationFooter,
  periodToRange,
  type PeriodValue,
} from "@/components/transactions/list-filter-bar";
import { TransactionDetailDialog } from "@/components/transactions/transaction-detail-dialog";
import { AlertRecordForm } from "@/components/bank-alerts/alert-record-form";
import { AlreadyRecordedDialog, SkipDialog } from "@/components/bank-alerts/alert-dialogs";
import { AlertDetailSheet, type AlertDetail } from "@/components/bank-alerts/alert-detail-sheet";
import { StatusChip } from "@/components/bank-alerts/status-chip";
import { fetcher } from "@/lib/swr-fetcher";
import { mutateBalances } from "@/lib/mutate-balances";
import { cn, formatINR } from "@/lib/utils";
import type { SkipReason } from "@/lib/bank-alerts/labels";
import type { AlertRow, listAlerts, Primary, Tab } from "@/lib/bank-alerts/page-data";

type ListData = Awaited<ReturnType<typeof listAlerts>>;
type BulkReply = {
  results: Array<{ id: string; ok: boolean; error?: string; linked?: boolean }>;
  undo: Array<{ id: string; to: string }>;
};

const PAGE = 100;
const DAY_MS = 86_400_000;

const TAB_LABELS: Array<[Tab, string]> = [
  ["needs", "Needs action"],
  ["recorded", "Recorded"],
  ["already", "Already recorded"],
  ["skipped", "Skipped"],
  ["ignored", "Ignored"],
  ["all", "All"],
];

const PRIMARY_LABEL: Record<Primary, string> = {
  record: "Record",
  "record-transfer": "Record as transfer",
  "record-card": "Record as card payment",
  "skip-both": "Skip both",
  already: "Already recorded…",
  confirm: "Confirm match",
  view: "View email",
  open: "Open",
  "move-back": "Move back",
  unignore: "It's a transaction",
};

const CHIP_TONE: Record<string, string> = {
  kind: "border-sky-200 bg-sky-50 text-sky-900 dark:border-sky-900 dark:bg-sky-950/50 dark:text-sky-200",
  plain: "border-border bg-muted/40 text-foreground",
  match: "border-sky-200 bg-sky-50 text-sky-900 dark:border-sky-900 dark:bg-sky-950/50 dark:text-sky-200",
  warn: "border-orange-200 bg-orange-50 text-orange-900 dark:border-orange-900 dark:bg-orange-950/40 dark:text-orange-200",
};

const isOpen = (r: { status: string }) => r.status === "PENDING" || r.status === "DUPLICATE" || r.status === "UNPARSED";
const canResend = (r: { status: string }) => r.status === "PENDING" || r.status === "DUPLICATE";
const canMoveBack = (r: AlertRow) =>
  r.status === "SKIPPED" || r.status === "ALREADY_RECORDED" || r.status === "IGNORED" || r.deleted;

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? "Something went wrong");
  return json as T;
}

/** "Today · Thu 27 Nov", "Yesterday · …", "Tue 25 Nov" — in IST. */
function dayLabel(ymd: string): string {
  const todayIst = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  const d = new Date(`${ymd}T00:00:00Z`);
  const label = d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  const diff = Math.round((new Date(`${todayIst}T00:00:00Z`).getTime() - d.getTime()) / DAY_MS);
  return diff === 0 ? `Today · ${label}` : diff === 1 ? `Yesterday · ${label}` : label;
}

function timeOf(iso: string) {
  return new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
}

function ago(iso: string | null): string {
  if (!iso) return "no email yet";
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

function signed(r: { direction: string | null; amount: number | null }) {
  return r.amount == null ? "—" : `${r.direction === "CREDIT" ? "+" : "−"}${formatINR(r.amount)}`;
}

export default function BankAlertsPage() {
  const [tab, setTab] = useState<Tab>("needs");
  const [sub, setSub] = useState<"" | "new" | "match" | "unread">("");
  const [dir, setDir] = useState<"" | "out" | "in">("");
  const [bank, setBank] = useState("");
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [period, setPeriod] = useState<PeriodValue>({ kind: "all" });
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const [detailId, setDetailId] = useState<string | null>(null);
  const [recordId, setRecordId] = useState<string | null>(null);
  const [skipIds, setSkipIds] = useState<string[] | null>(null);
  const [already, setAlready] = useState<{ ids: string[]; alert: AlertRow | AlertDetail | null } | null>(null);
  const [txnId, setTxnId] = useState<string | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  const url = useMemo(() => {
    const p = new URLSearchParams({ tab, offset: String(offset) });
    if (tab === "needs" && sub) p.set("sub", sub);
    if (dir) p.set("dir", dir);
    if (bank) p.set("bank", bank);
    if (q) p.set("q", q);
    const { from, to } = periodToRange(period);
    if (from) p.set("from", from);
    if (to) p.set("to", to);
    return `/api/bank-alerts/alerts?${p}`;
  }, [tab, sub, dir, bank, q, period, offset]);

  const { data, error, mutate, isLoading } = useSWR<ListData>(url, fetcher, { keepPreviousData: true });

  // A new view starts with nothing selected and on its first page.
  const viewKey = `${tab}|${sub}|${dir}|${bank}|${q}|${JSON.stringify(period)}`;
  const [lastView, setLastView] = useState(viewKey);
  if (viewKey !== lastView) {
    setLastView(viewKey);
    setSelected(new Set());
    setOffset(0);
  }

  const rows = useMemo(() => data?.rows ?? [], [data]);
  const byId = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  const groups = useMemo(() => {
    const out: Array<{ day: string; rows: AlertRow[]; out: number; in: number }> = [];
    for (const r of rows) {
      let g = out.find((x) => x.day === r.day);
      if (!g) {
        g = { day: r.day, rows: [], out: 0, in: 0 };
        out.push(g);
      }
      g.rows.push(r);
      if (r.amount != null) {
        if (r.direction === "CREDIT") g.in += r.amount;
        else g.out += r.amount;
      }
    }
    return out;
  }, [rows]);

  const chosen = rows.filter((r) => selected.has(r.id));
  const linked = !!data?.health.telegramLinked;
  const openIds = chosen.filter(isOpen).map((r) => r.id);
  const resendIds = linked ? chosen.filter(canResend).map((r) => r.id) : [];
  const backIds = chosen.filter(canMoveBack).map((r) => r.id);
  const net = chosen.reduce((s, r) => s + (r.amount == null ? 0 : r.direction === "CREDIT" ? r.amount : -r.amount), 0);
  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.id));

  const refresh = useCallback(async () => {
    await mutate();
  }, [mutate]);

  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  async function bulk(body: Record<string, unknown>, describe: (r: BulkReply) => string) {
    setBusy(true);
    try {
      const r = await post<BulkReply>("/api/bank-alerts/bulk", body);
      const failed = r.results.filter((x) => !x.ok);
      const msg = describe(r) + (failed.length ? ` · ${failed.length} not done: ${failed[0].error}` : "");
      const undo = r.undo;
      if (undo.length) {
        toast.success(msg, {
          duration: 8000,
          action: {
            label: "Undo",
            onClick: async () => {
              try {
                await post<BulkReply>("/api/bank-alerts/bulk", { action: "undo", items: undo });
                toast.success("Undone");
              } catch (e) {
                toast.error(e instanceof Error ? e.message : "Couldn't undo");
              }
              await refresh();
            },
          },
        });
      } else if (failed.length && failed.length === r.results.length) {
        toast.error(msg);
      } else {
        toast.success(msg);
      }
      setSelected((s) => {
        const n = new Set(s);
        for (const x of r.results) if (x.ok) n.delete(x.id);
        return n;
      });
      return r;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Something went wrong");
      return null;
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

  const doSkip = async (ids: string[], reason: SkipReason | null) => {
    const r = await bulk({ action: "skip", ids, reason }, (x) => `${plural(x.results.filter((y) => y.ok).length, "alert")} skipped`);
    if (r) setSkipIds(null);
  };
  const doResend = (ids: string[]) =>
    bulk({ action: "resend", ids }, (x) => `${plural(x.results.filter((y) => y.ok).length, "alert")} sent to Telegram again`);
  const doMoveBack = (ids: string[]) =>
    bulk({ action: "restore", ids }, (x) => `${plural(x.results.filter((y) => y.ok).length, "alert")} back in Needs action`);
  const doAlready = async (ids: string[], link: string | null | "auto") => {
    const r =
      link === "auto"
        ? await bulk({ action: "already", ids }, (x) => {
            const ok = x.results.filter((y) => y.ok);
            const l = ok.filter((y) => y.linked).length;
            return `${plural(ok.length, "alert")} marked as already recorded${ok.length > 1 || l ? ` · ${l} linked to an entry` : ""}`;
          })
        : await bulk({ action: "link", id: ids[0], transactionId: link }, () =>
            link ? "Linked to the entry · marked as already recorded" : "Marked as already recorded",
          );
    if (r) setAlready(null);
  };

  function runPrimary(r: AlertRow) {
    switch (r.primary) {
      case "record":
      case "record-transfer":
      case "record-card":
        setRecordId(r.id);
        break;
      case "skip-both":
        void doSkip(r.pairId ? [r.id, r.pairId] : [r.id], "FAILED_REVERSED");
        break;
      case "already":
        setAlready({ ids: [r.id], alert: r });
        break;
      case "confirm":
        void doAlready([r.id], "auto");
        break;
      case "view":
        setDetailId(r.id);
        break;
      case "open":
        if (r.linked) setTxnId(r.linked.id);
        break;
      case "move-back":
      case "unignore":
        void doMoveBack([r.id]);
        break;
    }
  }

  const recordRequest = useCallback(
    (method: "GET" | "POST", body?: unknown, query?: string) =>
      fetch(`/api/bank-alerts/${recordId}/form${query ?? ""}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      }),
    [recordId],
  );

  const notSetUp = error && /set up bank alerts/i.test(String((error as Error).message ?? ""));
  const stale = !!data?.health.stale;

  return (
    <div className="space-y-5 pb-28">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Bank alerts</h1>
          <p className="mt-1 text-sm text-muted-foreground">Every bank email your Mac sends in, and what became of it.</p>
        </div>
        {data && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-2 rounded-full border bg-card px-3 py-1.5">
              <span className={cn("h-2 w-2 rounded-full", stale || !data.health.lastIngestAt ? "bg-amber-500" : "bg-emerald-500")} />
              Mac agent · last email {ago(data.health.lastIngestAt)}
            </span>
            <span className="inline-flex items-center gap-2 rounded-full border bg-card px-3 py-1.5">
              <span className={cn("h-2 w-2 rounded-full", linked ? "bg-emerald-500" : "bg-muted-foreground/40")} />
              Telegram {linked ? "connected" : "not connected"}
            </span>
            <Link href="/settings#bank-alerts" className="rounded-lg border bg-card px-3 py-1.5 hover:bg-accent">
              Setup
            </Link>
          </div>
        )}
      </div>

      {notSetUp && (
        <div className="rounded-2xl border bg-card p-6">
          <h2 className="text-base font-semibold">Bring in your bank alerts</h2>
          <ol className="mt-3 list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
            <li>Generate a token and install the agent on the Mac that runs Apple Mail.</li>
            <li>Connect Telegram, if you want to record from your phone.</li>
            <li>Alerts start appearing here within a few minutes.</li>
          </ol>
          <Button className="mt-4" render={<Link href="/settings#bank-alerts" />}>
            Set up
          </Button>
        </div>
      )}
      {error && !notSetUp && <p className="text-sm text-destructive">{(error as Error).message || "Couldn't load alerts."}</p>}

      {stale && (
        <div role="alert" className="flex gap-3 rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          <TriangleAlert className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
          <div>
            <b className="font-semibold">No email from your Mac for {ago(data!.health.lastIngestAt).replace(" ago", "")}.</b>{" "}
            Alerts from that time on are missing here. Check that the Mac is awake, Mail is open and the agent is installed.
          </div>
        </div>
      )}
      {data && !linked && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border bg-card p-4 text-sm">
          <span className="text-muted-foreground">Alerts only show here until Telegram is connected; resending is off.</span>
          <Button size="sm" render={<Link href="/settings#bank-alerts" />}>
            Connect Telegram
          </Button>
        </div>
      )}

      {data && (
        <>
          <div role="tablist" aria-label="Alert status" className="flex flex-wrap gap-1 border-b">
            {TAB_LABELS.map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                onClick={() => setTab(key)}
                className={cn(
                  "-mb-px flex items-center gap-2 border-b-2 px-3 py-2.5 text-sm transition-colors",
                  tab === key ? "border-primary font-semibold text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {label}
                <span
                  className={cn(
                    "rounded-full px-2 py-px text-xs",
                    tab === key ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground",
                  )}
                >
                  {data.counts[key]}
                </span>
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="flex h-10 min-w-0 flex-1 basis-64 items-center gap-2 rounded-xl border bg-card px-3 sm:max-w-sm">
              <Search className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              <span className="sr-only">Search alerts</span>
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search payee, amount or reference"
                className="min-w-0 flex-1 bg-transparent text-sm outline-none"
              />
            </label>
            <div role="group" aria-label="Direction" className="flex rounded-xl bg-muted p-1">
              {(
                [
                  ["", "All"],
                  ["out", "Money out"],
                  ["in", "Money in"],
                ] as const
              ).map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={dir === v}
                  onClick={() => setDir(v)}
                  className={cn("rounded-lg px-3 py-1.5 text-sm", dir === v ? "bg-background shadow-sm" : "text-muted-foreground")}
                >
                  {label}
                </button>
              ))}
            </div>
            {data.banks.length > 1 && (
              <div className="w-40">
                <NativeSelect
                  value={bank}
                  onChange={setBank}
                  options={[{ value: "", label: "All banks" }, ...data.banks.map((b) => ({ value: b, label: b }))]}
                  placeholder="All banks"
                />
              </div>
            )}
            <ListFilterBar value={period} onChange={setPeriod} />
          </div>

          {tab === "needs" && (
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl border bg-card px-4 py-2.5 text-sm">
              <b className="font-semibold">{plural(data.counts.needs, "needs a decision", "need a decision")}</b>
              {data.summary.out > 0 && <span>−{formatINR(data.summary.out)} out</span>}
              {data.summary.in > 0 && <span className="text-emerald-700 dark:text-emerald-400">+{formatINR(data.summary.in)} in</span>}
              {data.summary.oldest && (
                <span className="text-muted-foreground">
                  Oldest from {new Date(data.summary.oldest).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" })}
                </span>
              )}
              {data.summary.pairs > 0 && (
                <span className="text-muted-foreground">{plural(data.summary.pairs, "pair")} close two alerts at once</span>
              )}
              <div className="ml-auto flex flex-wrap gap-1.5">
                {(
                  [
                    ["", "All", data.counts.needs],
                    ["new", "New", data.counts.new],
                    ["match", "Possible match", data.counts.match],
                    ["unread", "Couldn't read", data.counts.unread],
                  ] as const
                ).map(([v, label, n]) => (
                  <button
                    key={v}
                    type="button"
                    aria-pressed={sub === v}
                    onClick={() => setSub(v)}
                    className={cn(
                      "rounded-full border px-2.5 py-1 text-xs font-medium",
                      sub === v ? "border-foreground bg-foreground text-background" : "bg-background hover:bg-accent",
                    )}
                  >
                    {label} {n}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="overflow-hidden rounded-2xl border bg-card">
            <div className="flex items-center gap-3 border-b bg-muted/30 px-4 py-2.5 text-xs text-muted-foreground">
              <label className="flex cursor-pointer items-center gap-2.5">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-[var(--primary)]"
                  checked={allSelected}
                  disabled={rows.length === 0}
                  onChange={() => setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)))}
                />
                Select all in view
              </label>
              <span className="ml-auto">{isLoading ? "Loading…" : `${data.total} ${data.total === 1 ? "alert" : "alerts"} · newest first`}</span>
            </div>

            {rows.length === 0 && (
              <div className="flex flex-col items-center gap-2 px-6 py-14 text-center">
                {tab === "needs" && !q && !dir && !bank && period.kind === "all" ? (
                  <>
                    <span className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
                      <Check className="h-6 w-6 text-primary" aria-hidden="true" />
                    </span>
                    <span className="text-base font-semibold">All caught up</span>
                    <span className="max-w-xs text-sm text-muted-foreground">
                      Last email {ago(data.health.lastIngestAt)}. New alerts appear here and on Telegram as they arrive.
                    </span>
                  </>
                ) : (
                  <span className="text-sm text-muted-foreground">No alerts match.</span>
                )}
              </div>
            )}

            {groups.map((g) => (
              <div key={g.day}>
                <div className="flex justify-between gap-3 border-b bg-muted/30 px-4 py-2 text-xs font-semibold">
                  <span>{dayLabel(g.day)}</span>
                  <span className="font-medium text-muted-foreground">
                    {[g.out ? `−${formatINR(g.out)} out` : "", g.in ? `+${formatINR(g.in)} in` : ""].filter(Boolean).join(" · ")}
                  </span>
                </div>
                {g.rows.map((r) => (
                  <AlertListRow
                    key={r.id}
                    r={r}
                    selected={selected.has(r.id)}
                    onToggle={() => toggle(r.id)}
                    onPrimary={() => runPrimary(r)}
                    onDetails={() => setDetailId(r.id)}
                    onRecord={() => setRecordId(r.id)}
                    onAlready={() => setAlready({ ids: [r.id], alert: r })}
                    onSkip={() => setSkipIds([r.id])}
                    onResend={linked && canResend(r) ? () => void doResend([r.id]) : undefined}
                    onMoveBack={canMoveBack(r) ? () => void doMoveBack([r.id]) : undefined}
                    onOpenRecord={r.linked ? () => setTxnId(r.linked!.id) : undefined}
                    busy={busy}
                  />
                ))}
              </div>
            ))}
          </div>
          <PaginationFooter total={data.total} offset={offset} limit={PAGE} onChange={setOffset} />
        </>
      )}

      {chosen.length > 0 && (
        <div className="pointer-events-none fixed inset-x-0 bottom-20 z-40 flex justify-center px-3 md:bottom-6">
          <div
            role="region"
            aria-label="Actions for selected alerts"
            className="pointer-events-auto flex max-w-full items-center gap-1.5 overflow-x-auto whitespace-nowrap rounded-2xl bg-foreground px-3 py-2 text-background shadow-2xl"
          >
            <span className="px-1 text-sm font-semibold">{chosen.length} selected</span>
            <span className="mr-1 hidden text-xs opacity-70 sm:inline">
              {net < 0 ? "−" : "+"}
              {formatINR(Math.abs(net))} net
            </span>
            <BulkButton primary disabled={busy || !openIds.length} onClick={() => setAlready({ ids: openIds, alert: openIds.length === 1 ? byId.get(openIds[0]) ?? null : null })}>
              Already recorded{openIds.length !== chosen.length && openIds.length ? ` (${openIds.length})` : ""}
            </BulkButton>
            <BulkButton disabled={busy || !openIds.length} onClick={() => setSkipIds(openIds)}>
              Skip{openIds.length !== chosen.length && openIds.length ? ` (${openIds.length})` : ""}…
            </BulkButton>
            <BulkButton disabled={busy || !resendIds.length} onClick={() => void doResend(resendIds)}>
              Resend<span className="hidden sm:inline"> to Telegram</span>
              {resendIds.length ? ` (${resendIds.length})` : ""}
            </BulkButton>
            <BulkButton disabled={busy || !backIds.length} onClick={() => void doMoveBack(backIds)}>
              Move back{backIds.length ? ` (${backIds.length})` : ""}
            </BulkButton>
            <button type="button" className="rounded-lg px-2.5 py-2 text-sm opacity-70 hover:opacity-100" onClick={() => setSelected(new Set())}>
              Clear
            </button>
          </div>
        </div>
      )}

      <AlertDetailSheet
        alertId={detailId}
        onOpenChange={(o) => !o && setDetailId(null)}
        onRecord={(id) => {
          setDetailId(null);
          setRecordId(id);
        }}
        onAlready={(d) => {
          setDetailId(null);
          setAlready({ ids: [d.id], alert: d });
        }}
        onSkip={(id) => {
          setDetailId(null);
          setSkipIds([id]);
        }}
        onResend={(id) => void doResend([id])}
        onMoveBack={(id) => {
          setDetailId(null);
          void doMoveBack([id]);
        }}
        onOpenRecord={(id) => setTxnId(id)}
      />

      <Sheet open={!!recordId} onOpenChange={(o) => !o && setRecordId(null)}>
        <SheetContent side="right" className="w-full sm:max-w-md">
          <SheetHeader>
            <SheetTitle>Record this alert</SheetTitle>
          </SheetHeader>
          {recordId && (
            <AlertRecordForm
              key={recordId}
              alertId={recordId}
              request={recordRequest}
              showTitle={false}
              onDone={async (message) => {
                toast.success(message);
                setRecordId(null);
                await refresh();
                await mutateBalances();
              }}
              onClose={() => setRecordId(null)}
            />
          )}
        </SheetContent>
      </Sheet>

      <SkipDialog
        open={!!skipIds}
        onOpenChange={(o) => !o && setSkipIds(null)}
        count={skipIds?.length ?? 0}
        busy={busy}
        onConfirm={(reason) => skipIds && void doSkip(skipIds, reason)}
      />

      <AlreadyRecordedDialog
        open={!!already}
        onOpenChange={(o) => !o && setAlready(null)}
        alert={already?.alert ?? null}
        count={already?.ids.length ?? 0}
        busy={busy}
        onConfirm={(link) => already && void doAlready(already.ids, already.alert ? link : "auto")}
      />

      <TransactionDetailDialog transactionId={txnId} open={!!txnId} onOpenChange={(o) => !o && setTxnId(null)} />
    </div>
  );
}

function BulkButton({
  children,
  primary,
  disabled,
  onClick,
}: {
  children: React.ReactNode;
  primary?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "rounded-lg px-3 py-2 text-sm font-medium transition-opacity disabled:cursor-not-allowed disabled:opacity-40",
        primary ? "bg-background text-foreground" : "bg-background/15 hover:bg-background/25",
      )}
    >
      {children}
    </button>
  );
}

function AlertListRow({
  r,
  selected,
  onToggle,
  onPrimary,
  onDetails,
  onRecord,
  onAlready,
  onSkip,
  onResend,
  onMoveBack,
  onOpenRecord,
  busy,
}: {
  r: AlertRow;
  selected: boolean;
  onToggle: () => void;
  onPrimary: () => void;
  onDetails: () => void;
  onRecord: () => void;
  onAlready: () => void;
  onSkip: () => void;
  onResend?: () => void;
  onMoveBack?: () => void;
  onOpenRecord?: () => void;
  busy: boolean;
}) {
  const open = isOpen(r);
  const filled = open && (r.primary === "record" || r.primary === "confirm" || r.primary.startsWith("record-"));
  const Icon = r.amount == null ? Mail : r.direction === "CREDIT" ? ArrowDownLeft : ArrowUpRight;
  return (
    <div className={cn("flex flex-wrap items-start gap-x-3 gap-y-2 border-b px-4 py-3.5 last:border-b-0", selected && "bg-primary/5")}>
      <input
        type="checkbox"
        aria-label={`Select ${r.title}`}
        className="mt-1 h-4 w-4 shrink-0 accent-[var(--primary)] sm:mt-2.5"
        checked={selected}
        onChange={onToggle}
      />
      <span
        className={cn(
          "hidden h-9 w-9 shrink-0 items-center justify-center rounded-xl sm:flex",
          r.amount == null ? "bg-rose-500/10 text-rose-700" : r.direction === "CREDIT" ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" : "bg-muted",
        )}
        aria-hidden="true"
      >
        <Icon className="h-4 w-4" />
      </span>
      <button type="button" onClick={onDetails} className="flex min-w-0 flex-1 basis-0 flex-col items-start gap-1 text-left">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold">{r.title}</span>
          <StatusChip status={r.status} deleted={r.deleted} />
        </span>
        <span className="text-xs text-muted-foreground">
          {r.sourceLabel}
          {r.target ? ` → ${r.target}` : ""}
          {r.channel ? ` · ${r.channel}` : ""} · {timeOf(r.receivedAt)}
        </span>
        {(r.chip || r.linked || r.skipReason) && (
          <span className="mt-0.5 flex flex-wrap items-center gap-1.5">
            {r.chip && <span className={cn("rounded-lg border px-2 py-0.5 text-xs", CHIP_TONE[r.chip.tone])}>{r.chip.text}</span>}
            {r.pairText && (
              <span className="inline-flex items-center gap-1 text-xs text-sky-800 dark:text-sky-300">
                <Repeat className="h-3 w-3" aria-hidden="true" />
                {r.pairText}
              </span>
            )}
            {r.linked && (
              <span className="rounded-lg border bg-muted/40 px-2 py-0.5 text-xs">
                {r.linked.what} · “{r.linked.description}”
              </span>
            )}
            {r.skipReason && <span className="rounded-lg border bg-muted/40 px-2 py-0.5 text-xs">Reason: {r.skipReason}</span>}
          </span>
        )}
      </button>
      <span
        className={cn(
          "shrink-0 text-right text-[15px] font-semibold tabular-nums sm:w-28 sm:pt-2",
          r.direction === "CREDIT" && "text-emerald-700 dark:text-emerald-400",
        )}
      >
        {signed(r)}
      </span>
      <div className="flex w-full shrink-0 items-center justify-end gap-1.5 sm:w-64">
        <Button size="sm" variant={filled ? "default" : "outline"} onClick={onPrimary} disabled={busy}>
          {PRIMARY_LABEL[r.primary]}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label="More actions"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border bg-background hover:bg-accent"
          >
            <MoreHorizontal className="h-4 w-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={onDetails}>Details</DropdownMenuItem>
            {open && r.status !== "UNPARSED" && <DropdownMenuItem onClick={onRecord}>Record…</DropdownMenuItem>}
            {open && <DropdownMenuItem onClick={onAlready}>Already recorded…</DropdownMenuItem>}
            {open && <DropdownMenuItem onClick={onSkip}>Skip…</DropdownMenuItem>}
            {onResend && <DropdownMenuItem onClick={onResend}>Resend to Telegram</DropdownMenuItem>}
            {(onMoveBack || onOpenRecord) && <DropdownMenuSeparator />}
            {onOpenRecord && <DropdownMenuItem onClick={onOpenRecord}>Open the record</DropdownMenuItem>}
            {onMoveBack && (
              <DropdownMenuItem onClick={onMoveBack}>
                {r.status === "IGNORED" ? "It's a transaction" : "Move back to Needs action"}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
