"use client";

import { useState } from "react";
import useSWR, { mutate as globalMutate } from "swr";
import { Trash2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { fetcher } from "@/lib/swr-fetcher";
import { formatINR } from "@/lib/utils";

type Detail = {
  summary: { income: number; expense: number };
  events: unknown[];
  feedLogs: unknown[];
  vaccinations: unknown[];
  weighings: unknown[];
  mortality: unknown[];
  animals: unknown[];
  milkLogs: unknown[];
  eggLogs: unknown[];
  healthLogs: unknown[];
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Delete a batch for good — for one made by mistake or not worth keeping.
 * Lists what goes with it, and says that its money entries stay in
 * Transactions (untagged) since that money really moved. Closing is the way
 * to keep a finished batch for history.
 */
export function DeleteBatchDialog({
  open,
  onOpenChange,
  batch,
  onDeleted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  batch: { id: string; name: string; livestockId: string; active: boolean };
  onDeleted: () => void;
}) {
  const { data } = useSWR<Detail>(open ? `/api/livestock-batches/${batch.id}` : null, fetcher);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const records = data
    ? [
        [data.events.length, "movement"],
        [data.feedLogs.length, "feed entry", "feed entries"],
        [data.vaccinations.length, "vaccination"],
        [data.weighings.length, "weighing"],
        [data.mortality.length, "mortality entry", "mortality entries"],
        [data.animals.length, "tagged animal"],
        [data.milkLogs.length, "milk entry", "milk entries"],
        [data.eggLogs.length, "egg entry", "egg entries"],
        [data.healthLogs.length, "health entry", "health entries"],
      ]
        .filter(([n]) => (n as number) > 0)
        .map(([n, one, many]) => plural(n as number, one as string, many as string | undefined))
    : [];
  const money = data ? data.summary.income + data.summary.expense : 0;

  async function submit() {
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch(`/api/livestock-batches/${batch.id}`, { method: "DELETE" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Couldn't delete the batch");
        return;
      }
      await Promise.all([
        globalMutate(`/api/livestock-batches?livestockId=${batch.livestockId}&active=false`),
        globalMutate("/api/livestock"),
      ]);
      onOpenChange(false);
      onDeleted();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Delete {batch.name}?</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {!data ? (
            <p className="text-xs text-muted-foreground">Checking what&rsquo;s recorded…</p>
          ) : (
            <>
              <p className="text-xs">
                {records.length > 0
                  ? `Deletes the batch with its ${records.join(", ")}, and its documents. This can't be undone.`
                  : "Nothing is recorded under it yet. This can't be undone."}
              </p>
              {money > 0 && (
                <p className="rounded-lg border bg-muted/30 p-2.5 text-[11px] text-muted-foreground">
                  Its money entries
                  {data.summary.expense > 0 ? ` (${formatINR(data.summary.expense)} spent` : " ("}
                  {data.summary.expense > 0 && data.summary.income > 0 ? ", " : ""}
                  {data.summary.income > 0 ? `${formatINR(data.summary.income)} received` : ""}) stay in
                  Transactions and your balances, just no longer tagged to a batch. Delete them
                  there if they were a mistake too.
                </p>
              )}
              {batch.active && (
                <p className="text-[11px] text-muted-foreground">
                  Done with it but want to keep the history? Close the batch instead — it moves
                  to Closed.
                </p>
              )}
            </>
          )}
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="destructive" className="gap-1" onClick={submit} disabled={submitting || !data}>
            <Trash2 className="h-3.5 w-3.5" />
            {submitting ? "Deleting…" : "Delete batch"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
