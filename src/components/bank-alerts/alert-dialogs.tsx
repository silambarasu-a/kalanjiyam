"use client";

import { useEffect, useState } from "react";
import useSWR from "swr";
import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { fetcher } from "@/lib/swr-fetcher";
import { SKIP_REASONS, type SkipReason } from "@/lib/bank-alerts/labels";
import { cn, formatINR } from "@/lib/utils";
import type { Candidate } from "@/lib/bank-alerts/service";

function day(iso: string) {
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
}

/**
 * "Already recorded?" — for one alert, pick the entry it belongs to (the
 * matches first, a search for anything else) or none; for several, each is
 * linked to its one clear match where it has one.
 */
export function AlreadyRecordedDialog({
  open,
  onOpenChange,
  alert,
  count,
  busy,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The one alert, or null when several are selected. */
  alert: { id: string; title: string; amount: number | null; sourceLabel: string; day: string; direction: string | null } | null;
  count: number;
  busy: boolean;
  /** A transaction id, null for "none of these", or "auto" for several. */
  onConfirm: (link: string | null | "auto") => void;
}) {
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [picked, setPicked] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 300);
    return () => clearTimeout(t);
  }, [query]);

  const key = open && alert ? `/api/bank-alerts/${alert.id}/candidates${debounced ? `?q=${encodeURIComponent(debounced)}` : ""}` : null;
  const { data, isLoading } = useSWR<{ candidates: Candidate[] }>(key, fetcher);
  const candidates = data?.candidates ?? [];
  // Start on the one clear match, if there is one.
  const strong = candidates.filter((c) => c.strong);
  const chosen = picked !== undefined ? picked : !debounced && strong.length === 1 ? strong[0].id : undefined;

  function close(next: boolean) {
    if (!next) {
      setQuery("");
      setPicked(undefined);
    }
    onOpenChange(next);
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{alert ? "Already recorded?" : `Mark ${count} alerts as already recorded`}</DialogTitle>
          <DialogDescription>
            {alert
              ? `${alert.direction === "CREDIT" ? "+" : "−"}${alert.amount == null ? "—" : formatINR(alert.amount)} · ${alert.title} · ${alert.sourceLabel}. Pick the entry it belongs to, so it isn't counted twice.`
              : "Each one is linked to its one clear match — same amount on the same account within 3 days — where it has one. The rest are marked without a link."}
          </DialogDescription>
        </DialogHeader>

        {alert && (
          <div className="space-y-2" role="radiogroup" aria-label="Matching entries">
            {isLoading && <p className="text-sm text-muted-foreground">Looking for matches…</p>}
            {!isLoading && candidates.length === 0 && (
              <p className="text-sm text-muted-foreground">
                {debounced ? "Nothing found." : "No entry with this amount near that date."}
              </p>
            )}
            {candidates.map((c) => (
              <label
                key={c.id}
                className={cn(
                  "flex cursor-pointer items-start gap-3 rounded-xl border p-3 text-sm",
                  chosen === c.id && "border-2 border-primary bg-primary/5 p-[11px]",
                )}
              >
                <input
                  type="radio"
                  name="already-link"
                  className="mt-1 accent-[var(--primary)]"
                  checked={chosen === c.id}
                  onChange={() => setPicked(c.id)}
                />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex justify-between gap-2">
                    <b className="truncate font-semibold">“{c.description}” · {c.what}</b>
                    <span className="shrink-0 font-semibold tabular-nums">{formatINR(c.amount)}</span>
                  </span>
                  <span className="text-muted-foreground">
                    {day(c.date)}
                    {c.place ? ` · ${c.place}` : ""}
                    {c.strong ? " · same amount, account and day range" : ""}
                  </span>
                </span>
              </label>
            ))}
            <label
              className={cn(
                "flex cursor-pointer items-start gap-3 rounded-xl border p-3 text-sm",
                chosen === null && "border-2 border-primary bg-primary/5 p-[11px]",
              )}
            >
              <input
                type="radio"
                name="already-link"
                className="mt-1 accent-[var(--primary)]"
                checked={chosen === null}
                onChange={() => setPicked(null)}
              />
              <span className="flex flex-col gap-0.5">
                <b className="font-semibold">None of these</b>
                <span className="text-muted-foreground">Mark it as already recorded without a link</span>
              </span>
            </label>
            <label className="flex h-10 items-center gap-2 rounded-xl border px-3">
              <Search className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              <span className="sr-only">Find another entry</span>
              <input
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPicked(undefined);
                }}
                placeholder="Find another entry by name or amount"
                className="min-w-0 flex-1 bg-transparent text-sm outline-none"
              />
            </label>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            disabled={busy || (!!alert && chosen === undefined)}
            onClick={() => onConfirm(alert ? (chosen ?? null) : "auto")}
          >
            {busy ? "Saving…" : alert ? (chosen ? "Link and close" : "Mark as already recorded") : `Mark ${count}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Skip one or more alerts, with an optional reason. */
export function SkipDialog({
  open,
  onOpenChange,
  count,
  busy,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  count: number;
  busy: boolean;
  onConfirm: (reason: SkipReason | null) => void;
}) {
  const [reason, setReason] = useState<SkipReason | null>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setReason(null);
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{count === 1 ? "Skip this alert" : `Skip ${count} alerts`}</DialogTitle>
          <DialogDescription>Nothing is recorded for {count === 1 ? "it" : "them"}. The Skipped tab can bring {count === 1 ? "it" : "them"} back.</DialogDescription>
        </DialogHeader>
        <fieldset className="space-y-3">
          <legend className="mb-2 text-xs font-medium">
            Why? <span className="font-normal text-muted-foreground">(optional, helps later)</span>
          </legend>
          <div className="flex flex-wrap gap-2">
            {(Object.keys(SKIP_REASONS) as SkipReason[]).map((r) => (
              <button
                key={r}
                type="button"
                aria-pressed={reason === r}
                onClick={() => setReason(reason === r ? null : r)}
                className={cn(
                  "rounded-full border px-3 py-1.5 text-sm transition-colors",
                  reason === r ? "border-2 border-primary bg-primary/5 px-[11px] py-[5px] font-medium text-primary" : "hover:bg-accent",
                )}
              >
                {SKIP_REASONS[r]}
              </button>
            ))}
          </div>
          <p className="rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs">
            Already in your books? Use <b>Already recorded</b> instead, so the alert is linked to the entry.
          </p>
        </fieldset>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => onConfirm(reason)} disabled={busy}>
            {busy ? "Skipping…" : count === 1 ? "Skip" : `Skip ${count}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
