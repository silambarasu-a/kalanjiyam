"use client";

import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  MeterReadingsFields,
  readingsDraftFrom,
  readingsPayload,
  readingsProblem,
} from "@/components/bills/meter-readings-fields";

type ReadingsBill = {
  id: string;
  billDate: string;
  previousReading: number | null;
  currentReading: number | null;
  exportPreviousReading: number | null;
  exportCurrentReading: number | null;
};

/**
 * An electricity bill's meter readings, paid or not — a bill paid from a
 * bank alert is added without them, and readings aren't money, so they
 * stay editable after the payment.
 */
export function EditReadingsDialog({
  bill,
  netMetered,
  onOpenChange,
  onSaved,
}: {
  bill: ReadingsBill;
  netMetered: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const [readings, setReadings] = useState(() => readingsDraftFrom(bill));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const day = new Date(bill.billDate).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });

  async function submit() {
    setError(null);
    const problem = readingsProblem(readings, netMetered);
    if (problem) return setError(problem);
    setSubmitting(true);
    try {
      const res = await fetch(`/api/utility-bills/${bill.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(readingsPayload(readings, netMetered)),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Could not save");
        return;
      }
      onSaved();
      onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Meter readings · bill of {day}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          {netMetered && (
            <p className="text-xs text-muted-foreground">
              Copy both registers from the bill: import is what you drew from the grid, export is what the
              panels fed back.
            </p>
          )}
          <MeterReadingsFields netMetered={netMetered} value={readings} onChange={setReadings} />
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={submitting}>
            {submitting ? "Saving…" : "Save readings"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
