"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import useSWR, { mutate as globalMutate } from "swr";
import {
  ArrowLeft,
  ArrowRight,
  Archive,
  Plus,
  RotateCcw,
  Stethoscope,
  Trash2,
  Utensils,
  Activity,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DateInput } from "@/components/ui/date-input";
import { NativeSelect } from "@/components/ui/native-select";
import { DescriptionField } from "@/components/ui/description-field";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ContractFormDialog } from "@/components/livestock/contract-form-dialog";
import {
  BatchActionDialog,
  type BatchActionTab,
} from "@/components/livestock/batch-action-dialog";
import { CloseBatchDialog } from "@/components/livestock/close-batch-dialog";
import { DeleteBatchDialog } from "@/components/livestock/delete-batch-dialog";
import { NavigatingCard } from "@/components/ui/navigating-card";
import { formatDate } from "@/lib/utils";
import { fetcher } from "@/lib/swr-fetcher";

type ProductionType =
  | "BROILER_CONTRACT"
  | "BROILER_INDEPENDENT"
  | "LAYER"
  | "COUNTRY_CHICKEN"
  | "DAIRY"
  | "MEAT_GOAT"
  | "MEAT_SHEEP"
  | "DUAL_PURPOSE";

type Batch = {
  id: string;
  name: string;
  productionType: ProductionType;
  contractId: string | null;
  startDate: string;
  endDate: string | null;
  expectedCycleDays: number | null;
  initialCount: number;
  currentCount: number;
  initialAvgWeight: number | null;
  targetWeight: number | null;
  targetFCR: number | null;
  notes: string | null;
  active: boolean;
  livestock: { id: string; name: string };
};

type ContractRow = {
  id: string;
  integratorName: string;
  contractRef: string | null;
};

type Land = {
  id: string;
  name: string;
  area: number | null;
  areaUnit: string | null;
};

const PRODUCTION_TYPES: {
  value: ProductionType;
  label: string;
  desc: string;
  defaultCycle?: number;
  wantsWeight: boolean;
  wantsContract: boolean;
}[] = [
  {
    value: "BROILER_CONTRACT",
    label: "Broiler (contract)",
    desc: "Suguna / Sakthi / Venky's etc. provide chicks + feed; integrator lifts at exit.",
    defaultCycle: 42,
    wantsWeight: true,
    wantsContract: true,
  },
  {
    value: "BROILER_INDEPENDENT",
    label: "Broiler (independent)",
    desc: "You buy chicks, feed, and sell directly to market.",
    defaultCycle: 45,
    wantsWeight: true,
    wantsContract: false,
  },
  {
    value: "LAYER",
    label: "Layer flock",
    desc: "Commercial egg birds — long-cycle, daily egg collection.",
    defaultCycle: 500,
    wantsWeight: false,
    wantsContract: false,
  },
  {
    value: "COUNTRY_CHICKEN",
    label: "Country chicken",
    desc: "Naattu kozhi — meat + eggs, free-range, slower growth.",
    defaultCycle: 150,
    wantsWeight: true,
    wantsContract: false,
  },
  {
    value: "DAIRY",
    label: "Dairy",
    desc: "Cow / buffalo — milk income, open-ended cycle.",
    wantsWeight: false,
    wantsContract: false,
  },
  {
    value: "MEAT_GOAT",
    label: "Goat (meat)",
    desc: "Mutton goats — weight-based sale.",
    wantsWeight: true,
    wantsContract: false,
  },
  {
    value: "MEAT_SHEEP",
    label: "Sheep (meat)",
    desc: "Mutton sheep — weight-based sale.",
    wantsWeight: true,
    wantsContract: false,
  },
  {
    value: "DUAL_PURPOSE",
    label: "Other / dual-purpose",
    desc: "Mixed or breeding stock — minimum fields, customise as you go.",
    wantsWeight: false,
    wantsContract: false,
  },
];

const PRODUCTION_LABEL: Record<ProductionType, string> = Object.fromEntries(
  PRODUCTION_TYPES.map((p) => [p.value, p.label]),
) as Record<ProductionType, string>;

export default function LivestockDetailPage() {
  const params = useParams<{ id: string }>();
  const livestockId = params?.id ?? "";

  const { data: parentRes } = useSWR<{
    livestock: { id: string; name: string; species: string | null };
  }>(livestockId ? `/api/livestock/${livestockId}` : null, fetcher);
  const { data: batchesRes, isLoading } = useSWR<{ batches: Batch[] }>(
    livestockId
      ? `/api/livestock-batches?livestockId=${livestockId}&active=false`
      : null,
    fetcher,
  );

  const [tab, setTab] = useState<"active" | "closed">("active");
  const [createBatchOpen, setCreateBatchOpen] = useState(false);
  const [actionBatch, setActionBatch] = useState<{
    batch: Batch;
    tab: BatchActionTab;
  } | null>(null);

  const [closeBatch, setCloseBatch] = useState<Batch | null>(null);
  const [deleteBatch, setDeleteBatch] = useState<Batch | null>(null);
  const listKey = `/api/livestock-batches?livestockId=${livestockId}&active=false`;

  async function reopen(b: Batch) {
    if (!confirm(`Reopen ${b.name}? It moves back to Active.`)) return;
    const res = await fetch(`/api/livestock-batches/${b.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ active: true }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      toast.error(body.error ?? "Couldn't reopen the batch");
      return;
    }
    toast.success(`${b.name} reopened`);
    await Promise.all([globalMutate(listKey), globalMutate("/api/livestock")]);
  }

  const batches = batchesRes?.batches ?? [];
  const active = batches.filter((b) => b.active);
  const closed = batches.filter((b) => !b.active);
  const visible = tab === "active" ? active : closed;

  const totalHead = active.reduce((s, b) => s + b.currentCount, 0);
  const totalBatches = active.length;
  const totalContract = active.filter(
    (b) => b.productionType === "BROILER_CONTRACT",
  ).length;

  return (
    <div className="space-y-6">
      <div>
        <Link
          href="/livestock"
          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3 w-3" /> All livestock
        </Link>
        <div className="mt-1 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              {parentRes?.livestock?.name ?? "…"}
            </h1>
            {parentRes?.livestock?.species && (
              <p className="mt-1 text-sm text-muted-foreground">
                {parentRes.livestock.species}
              </p>
            )}
          </div>
          <Button onClick={() => setCreateBatchOpen(true)} className="gap-2">
            <Plus className="h-4 w-4" /> New batch
          </Button>
        </div>
      </div>

      <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <KpiCard label="Active batches" value={`${totalBatches}`} />
        <KpiCard label="Live head" value={`${totalHead}`} />
        <KpiCard
          label="Contract batches"
          value={`${totalContract}`}
          hint={
            totalContract > 0 ? "Suguna / Sakthi-style growing" : undefined
          }
        />
        <KpiCard label="Closed history" value={`${closed.length}`} />
      </section>

      <div className="flex items-center gap-2">
        <div className="flex rounded-md border bg-card p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => setTab("active")}
            className={`rounded px-3 py-1 transition-colors ${
              tab === "active"
                ? "bg-muted font-medium text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Active ({active.length})
          </button>
          <button
            type="button"
            onClick={() => setTab("closed")}
            className={`rounded px-3 py-1 transition-colors ${
              tab === "closed"
                ? "bg-muted font-medium text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Closed ({closed.length})
          </button>
        </div>
      </div>

      {isLoading ? (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <BatchCardSkeleton key={i} />
          ))}
        </div>
      ) : visible.length === 0 ? (
        <div className="rounded-xl border border-dashed bg-card p-10 text-center">
          <p className="text-sm font-medium">
            {tab === "active" ? "No active batches." : "No closed batches."}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {tab === "active"
              ? "Create your first batch to start tracking head count, feed, and P&L."
              : "Closed batches stay here for history. They won't count toward the active head."}
          </p>
          {tab === "active" && (
            <Button
              onClick={() => setCreateBatchOpen(true)}
              className="mt-4 gap-2"
            >
              <Plus className="h-4 w-4" /> New batch
            </Button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {visible.map((b) => (
            <BatchCard
              key={b.id}
              batch={b}
              onRecordEvent={() =>
                setActionBatch({ batch: b, tab: "event" })
              }
              onLogFeed={() => setActionBatch({ batch: b, tab: "feed" })}
              onLogVaccination={() =>
                setActionBatch({ batch: b, tab: "vaccination" })
              }
              onClose={() => setCloseBatch(b)}
              onReopen={() => reopen(b)}
              onDelete={() => setDeleteBatch(b)}
            />
          ))}
        </div>
      )}

      {closeBatch && (
        <CloseBatchDialog
          key={`close-${closeBatch.id}`}
          open
          onOpenChange={(o) => !o && setCloseBatch(null)}
          batchId={closeBatch.id}
          batchName={closeBatch.name}
          isContract={closeBatch.productionType === "BROILER_CONTRACT"}
          onClosed={() => {
            toast.success(`${closeBatch.name} closed — it's under Closed now`);
            void globalMutate(listKey);
            void globalMutate("/api/livestock");
          }}
        />
      )}
      {deleteBatch && (
        <DeleteBatchDialog
          key={`delete-${deleteBatch.id}`}
          open
          onOpenChange={(o) => !o && setDeleteBatch(null)}
          batch={{ id: deleteBatch.id, name: deleteBatch.name, livestockId, active: deleteBatch.active }}
          onDeleted={() => toast.success(`${deleteBatch.name} deleted`)}
        />
      )}
      <CreateBatchDialog
        key={`create-${createBatchOpen}`}
        livestockId={livestockId}
        open={createBatchOpen}
        onClose={() => setCreateBatchOpen(false)}
      />
      <BatchActionDialog
        key={`action-${actionBatch?.batch.id ?? "none"}-${actionBatch?.tab ?? "none"}`}
        open={!!actionBatch}
        onOpenChange={(o) => !o && setActionBatch(null)}
        batch={
          actionBatch
            ? {
                id: actionBatch.batch.id,
                name: actionBatch.batch.name,
                currentCount: actionBatch.batch.currentCount,
                livestockId: actionBatch.batch.livestock.id,
              }
            : null
        }
        tab={actionBatch?.tab ?? null}
      />
    </div>
  );
}

function BatchCard({
  batch,
  onRecordEvent,
  onLogFeed,
  onLogVaccination,
  onClose,
  onReopen,
  onDelete,
}: {
  batch: Batch;
  onRecordEvent: () => void;
  onLogFeed: () => void;
  onLogVaccination: () => void;
  onClose: () => void;
  onReopen: () => void;
  onDelete: () => void;
}) {
  const [nowMs] = useState(() => Date.now());
  const daysInCycle = Math.max(
    0,
    Math.floor((nowMs - new Date(batch.startDate).getTime()) / 86400000),
  );
  const progress =
    batch.expectedCycleDays && batch.expectedCycleDays > 0
      ? Math.min(100, Math.round((daysInCycle / batch.expectedCycleDays) * 100))
      : null;
  const headDelta = batch.initialCount - batch.currentCount;
  const mortalityHint =
    batch.initialCount > 0 && headDelta > 0
      ? `${((headDelta / batch.initialCount) * 100).toFixed(1)}% loss`
      : null;

  // The card is a Link to the detail page; the per-action buttons sit
  // inside the link but stop propagation so they don't trigger nav.
  const stop = (handler: () => void) => (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    handler();
  };

  return (
    <NavigatingCard
      href={`/livestock/${batch.livestock.id}/batches/${batch.id}`}
      ariaLabel={`Open batch ${batch.name}`}
      className="rounded-xl border bg-card p-4 hover:shadow-sm hover:border-primary/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="secondary" className="text-[10px]">
              {PRODUCTION_LABEL[batch.productionType]}
            </Badge>
            {!batch.active && (
              <Badge variant="outline" className="text-[10px]">
                Closed
              </Badge>
            )}
            {batch.contractId && (
              <Badge className="bg-violet-100 text-violet-800 text-[10px] dark:bg-violet-950 dark:text-violet-300">
                Under contract
              </Badge>
            )}
          </div>
          <h3 className="mt-1.5 truncate text-base font-semibold">
            {batch.name}
          </h3>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Started {formatDate(batch.startDate)}
            {batch.expectedCycleDays
              ? ` · target ${batch.expectedCycleDays}d cycle`
              : ""}
          </p>
        </div>
        <div className="shrink-0 text-right">
          <div className="text-2xl font-semibold leading-none tabular-nums">
            {batch.currentCount}
          </div>
          <div className="mt-0.5 text-[10px] text-muted-foreground">
            of {batch.initialCount}
          </div>
          {mortalityHint && (
            <div className="mt-0.5 text-[10px] text-amber-700 dark:text-amber-400">
              {mortalityHint}
            </div>
          )}
        </div>
      </div>

      <div className="mt-3 grid grid-cols-3 gap-2 text-[11px]">
        <MiniMetric
          label="Day"
          value={`${daysInCycle}${batch.expectedCycleDays ? ` / ${batch.expectedCycleDays}` : ""}`}
        />
        <MiniMetric
          label="Arrival kg"
          value={
            batch.initialAvgWeight != null
              ? `${batch.initialAvgWeight} kg`
              : "—"
          }
        />
        <MiniMetric
          label="Target kg"
          value={batch.targetWeight != null ? `${batch.targetWeight} kg` : "—"}
        />
      </div>

      {progress != null && (
        <div className="mt-3 h-1 overflow-hidden rounded-full bg-muted">
          <div
            className={`h-full ${progress >= 100 ? "bg-amber-500" : "bg-primary"}`}
            style={{ width: `${progress}%` }}
          />
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        {batch.active ? (
          <>
            <Button
              size="sm"
              variant="outline"
              className="gap-1"
              onClick={stop(onRecordEvent)}
            >
              <Activity className="h-3.5 w-3.5" /> Event
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="gap-1"
              onClick={stop(onLogFeed)}
            >
              <Utensils className="h-3.5 w-3.5" /> Feed
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="gap-1"
              onClick={stop(onLogVaccination)}
            >
              <Stethoscope className="h-3.5 w-3.5" /> Vaccine
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Close ${batch.name}`}
              title="Close — move to Closed"
              onClick={stop(onClose)}
            >
              <Archive className="h-3.5 w-3.5" />
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            variant="outline"
            className="gap-1"
            onClick={stop(onReopen)}
          >
            <RotateCcw className="h-3.5 w-3.5" /> Reopen
          </Button>
        )}
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={`Delete ${batch.name}`}
          title="Delete"
          className="text-destructive hover:text-destructive"
          onClick={stop(onDelete)}
        >
          <Trash2 className="h-3.5 w-3.5" />
        </Button>
        <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-muted-foreground group-hover:text-foreground">
          Details <ArrowRight className="h-3 w-3" />
        </span>
      </div>
    </NavigatingCard>
  );
}

function BatchCardSkeleton() {
  return (
    <div className="rounded-xl border bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1 space-y-2">
          <div className="flex gap-1.5">
            <Skeleton className="h-4 w-20 rounded-full" />
            <Skeleton className="h-4 w-16 rounded-full" />
          </div>
          <Skeleton className="h-5 w-3/5" />
          <Skeleton className="h-3 w-2/5" />
        </div>
        <div className="shrink-0 space-y-1.5 text-right">
          <Skeleton className="h-6 w-12 ml-auto" />
          <Skeleton className="h-3 w-10 ml-auto" />
        </div>
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2">
        <Skeleton className="h-10" />
        <Skeleton className="h-10" />
        <Skeleton className="h-10" />
      </div>
      <div className="mt-3 flex gap-1.5">
        <Skeleton className="h-7 w-16 rounded-md" />
        <Skeleton className="h-7 w-16 rounded-md" />
        <Skeleton className="h-7 w-16 rounded-md" />
      </div>
    </div>
  );
}

function MiniMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border bg-muted/30 px-2 py-1.5">
      <div className="text-[9px] uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="text-xs font-medium tabular-nums">{value}</div>
    </div>
  );
}

function KpiCard({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div className="rounded-xl border bg-card p-3">
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="mt-1 text-base font-semibold tabular-nums">{value}</div>
      {hint && (
        <div className="mt-0.5 text-[10px] text-muted-foreground">{hint}</div>
      )}
    </div>
  );
}

function CreateBatchDialog({
  livestockId,
  open,
  onClose,
}: {
  livestockId: string;
  open: boolean;
  onClose: () => void;
}) {
  const today = useMemo(() => new Date().toISOString().slice(0, 10), []);
  const { data: contractsRes } = useSWR<{ contracts: ContractRow[] }>(
    open ? "/api/livestock-contracts" : null,
    fetcher,
  );
  const { data: landsRes } = useSWR<{ lands: Land[] }>(
    open ? "/api/land" : null,
    fetcher,
  );

  const [productionType, setProductionType] =
    useState<ProductionType>("DUAL_PURPOSE");
  const [name, setName] = useState("");
  const [startDate, setStartDate] = useState(today);
  const [initialCount, setInitialCount] = useState("0");
  const [expectedCycleDays, setExpectedCycleDays] = useState("");
  const [initialAvgWeight, setInitialAvgWeight] = useState("");
  const [targetWeight, setTargetWeight] = useState("");
  const [targetFCR, setTargetFCR] = useState("");
  const [contractId, setContractId] = useState("");
  const [landId, setLandId] = useState("");
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [contractDialogOpen, setContractDialogOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    /* eslint-disable react-hooks/set-state-in-effect -- reset on open */
    setProductionType("DUAL_PURPOSE");
    setName("");
    setStartDate(today);
    setInitialCount("0");
    setExpectedCycleDays("");
    setInitialAvgWeight("");
    setTargetWeight("");
    setTargetFCR("");
    setContractId("");
    setLandId("");
    setNotes("");
    setError(null);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [open, today]);

  const meta =
    PRODUCTION_TYPES.find((p) => p.value === productionType) ??
    PRODUCTION_TYPES[PRODUCTION_TYPES.length - 1];

  function pickType(next: ProductionType) {
    const m = PRODUCTION_TYPES.find((p) => p.value === next);
    setProductionType(next);
    if (m?.defaultCycle && !expectedCycleDays) {
      setExpectedCycleDays(String(m.defaultCycle));
    }
  }

  async function submit() {
    setError(null);
    if (!name.trim()) return setError("Name is required");
    if (meta.wantsContract && !contractId)
      return setError("Pick a contract — broiler-contract batches need one");
    setSubmitting(true);
    try {
      const res = await fetch("/api/livestock-batches", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          livestockId,
          name: name.trim(),
          productionType,
          contractId: contractId || undefined,
          landId: landId || undefined,
          startDate,
          initialCount: Number(initialCount) || 0,
          expectedCycleDays: expectedCycleDays
            ? Number(expectedCycleDays)
            : null,
          initialAvgWeight: initialAvgWeight
            ? Number(initialAvgWeight)
            : null,
          targetWeight: targetWeight ? Number(targetWeight) : null,
          targetFCR: targetFCR ? Number(targetFCR) : null,
          notes: notes.trim() || undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        setError(body.error ?? "Failed");
        return;
      }
      globalMutate(
        `/api/livestock-batches?livestockId=${livestockId}&active=false`,
      );
      globalMutate("/api/livestock");
      onClose();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New batch</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <Label className="text-xs">Production type</Label>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Drives which fields you need to fill in and which tabs the
              detail page shows.
            </p>
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
              {PRODUCTION_TYPES.map((p) => {
                const active = productionType === p.value;
                return (
                  <button
                    key={p.value}
                    type="button"
                    onClick={() => pickType(p.value)}
                    className={`rounded-lg border p-2.5 text-left text-xs transition-colors ${
                      active
                        ? "border-primary bg-primary/5 ring-1 ring-primary/30"
                        : "border-input bg-card hover:border-input/80"
                    }`}
                  >
                    <div className="text-xs font-medium">{p.label}</div>
                    <div className="mt-0.5 text-[10px] text-muted-foreground line-clamp-2">
                      {p.desc}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1">
            <Label className="text-xs">Batch name</Label>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
              maxLength={80}
              placeholder="e.g. Batch-Apr-2026, Shed-A round 12"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-xs">Start date</Label>
              <DateInput
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Initial count</Label>
              <Input
                inputMode="numeric"
                value={initialCount}
                onChange={(e) =>
                  setInitialCount(e.target.value.replace(/\D/g, "").slice(0, 7))
                }
              />
            </div>
          </div>

          <div className="space-y-1">
            <Label className="text-xs">
              Expected cycle (days){" "}
              <span className="font-normal text-muted-foreground">
                {meta.defaultCycle ? `· typical ~${meta.defaultCycle}` : ""}
              </span>
            </Label>
            <Input
              inputMode="numeric"
              value={expectedCycleDays}
              onChange={(e) =>
                setExpectedCycleDays(
                  e.target.value.replace(/\D/g, "").slice(0, 4),
                )
              }
              placeholder={meta.defaultCycle ? String(meta.defaultCycle) : ""}
            />
          </div>

          {meta.wantsWeight && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <Label className="text-xs">Arrival wt (kg/bird)</Label>
                <Input
                  inputMode="decimal"
                  value={initialAvgWeight}
                  onChange={(e) =>
                    setInitialAvgWeight(
                      e.target.value.replace(/[^\d.]/g, "").slice(0, 8),
                    )
                  }
                  placeholder="0.045"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Target exit wt (kg)</Label>
                <Input
                  inputMode="decimal"
                  value={targetWeight}
                  onChange={(e) =>
                    setTargetWeight(
                      e.target.value.replace(/[^\d.]/g, "").slice(0, 8),
                    )
                  }
                  placeholder="2.20"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Target FCR</Label>
                <Input
                  inputMode="decimal"
                  value={targetFCR}
                  onChange={(e) =>
                    setTargetFCR(
                      e.target.value.replace(/[^\d.]/g, "").slice(0, 6),
                    )
                  }
                  placeholder="1.70"
                />
              </div>
            </div>
          )}

          {meta.wantsContract && (
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <Label className="text-xs">Integrator contract</Label>
                <button
                  type="button"
                  onClick={() => setContractDialogOpen(true)}
                  className="text-[11px] text-primary hover:underline"
                >
                  + New contract
                </button>
              </div>
              <NativeSelect
                value={contractId}
                onChange={setContractId}
                placeholder="— pick a contract —"
                options={(contractsRes?.contracts ?? []).map((c) => ({
                  value: c.id,
                  label: c.contractRef
                    ? `${c.integratorName} · ${c.contractRef}`
                    : c.integratorName,
                }))}
                searchable
              />
              <p className="text-[10px] text-muted-foreground">
                Drives the expected-payout estimator on the batch detail page.
              </p>
            </div>
          )}

          {(landsRes?.lands ?? []).length > 0 && (
            <div className="space-y-1">
              <Label className="text-xs">
                Shed / land{" "}
                <span className="font-normal text-muted-foreground">
                  (optional · groups batches by location)
                </span>
              </Label>
              <NativeSelect
                value={landId}
                onChange={setLandId}
                placeholder="— no land link —"
                options={[
                  { value: "", label: "— no land link —" },
                  ...(landsRes?.lands ?? []).map((l) => ({
                    value: l.id,
                    label:
                      l.area != null && l.areaUnit
                        ? `${l.name} · ${l.area} ${l.areaUnit}`
                        : l.name,
                  })),
                ]}
                searchable
              />
            </div>
          )}

          <DescriptionField
            label="Notes"
            value={notes}
            onChange={setNotes}
            placeholder="Shed, supplier, anything worth recording…"
            maxLength={500}
            rows={2}
          />

          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            onClick={submit}
            disabled={submitting || !name.trim()}
          >
            {submitting ? "Creating…" : "Create batch"}
          </Button>
        </DialogFooter>

        <ContractFormDialog
          key={`contract-${contractDialogOpen}`}
          open={contractDialogOpen}
          onOpenChange={setContractDialogOpen}
          onSaved={(newId) => {
            globalMutate("/api/livestock-contracts");
            if (newId) setContractId(newId);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
