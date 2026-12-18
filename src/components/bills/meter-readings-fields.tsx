"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { fmtUnits, netUnits, unitsBetween } from "@/lib/meter-readings";

/**
 * An electricity bill's meter readings as typed. A plain meter uses the
 * import pair only; a rooftop-solar connection on a bidirectional (net)
 * meter also has the export register, and is billed import − export.
 */
export type MeterReadingDraft = {
  importPrev: string;
  importCurr: string;
  exportPrev: string;
  exportCurr: string;
};

export const EMPTY_READINGS: MeterReadingDraft = {
  importPrev: "",
  importCurr: "",
  exportPrev: "",
  exportCurr: "",
};

const str = (n: number | null | undefined) => (n != null ? String(n) : "");
const num = (s: string) => (s.trim() === "" ? null : Number(s));
const clean = (s: string) => s.replace(/[^\d.]/g, "");

/** A bill's stored readings as a draft. */
export function readingsDraftFrom(b: {
  previousReading: number | null;
  currentReading: number | null;
  exportPreviousReading?: number | null;
  exportCurrentReading?: number | null;
}): MeterReadingDraft {
  return {
    importPrev: str(b.previousReading),
    importCurr: str(b.currentReading),
    exportPrev: str(b.exportPreviousReading),
    exportCurr: str(b.exportCurrentReading),
  };
}

/** Why the readings can't be saved, or null. */
export function readingsProblem(d: MeterReadingDraft, netMetered: boolean): string | null {
  const typed = netMetered ? [d.importPrev, d.importCurr, d.exportPrev, d.exportCurr] : [d.importPrev, d.importCurr];
  if (typed.some((s) => s.trim() !== "" && !Number.isFinite(Number(s)))) {
    return "Enter the meter readings as numbers";
  }
  return null;
}

/**
 * The API's reading fields. The export register goes only for a net
 * meter, so editing a plain meter's bill never clears what's there.
 */
export function readingsPayload(d: MeterReadingDraft, netMetered: boolean) {
  return {
    previousReading: num(d.importPrev),
    currentReading: num(d.importCurr),
    ...(netMetered
      ? { exportPreviousReading: num(d.exportPrev), exportCurrentReading: num(d.exportCurr) }
      : {}),
  };
}

/** Units on each register and, on a net meter, the units billed. */
export function readingsUnits(d: MeterReadingDraft) {
  const imported = unitsBetween(num(d.importPrev), num(d.importCurr));
  const exported = unitsBetween(num(d.exportPrev), num(d.exportCurr));
  return { imported, exported, net: netUnits(imported, exported) };
}

function Chip({ children }: { children: React.ReactNode }) {
  return (
    <p className="mt-1 inline-flex items-center rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-medium text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
      {children}
    </p>
  );
}

function Pair({
  prev,
  curr,
  onPrev,
  onCurr,
  prevLabel,
  currLabel,
  prevHint,
  units,
  unitsLabel,
}: {
  prev: string;
  curr: string;
  onPrev: (v: string) => void;
  onCurr: (v: string) => void;
  prevLabel: string;
  currLabel: string;
  prevHint?: string | null;
  units: number | null;
  unitsLabel: string;
}) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <div>
        <Label>{prevLabel}</Label>
        <Input value={prev} onChange={(e) => onPrev(clean(e.target.value))} inputMode="decimal" placeholder="—" />
        {prevHint && <p className="mt-1 text-[10px] text-muted-foreground">{prevHint}</p>}
      </div>
      <div>
        <Label>{currLabel}</Label>
        <Input value={curr} onChange={(e) => onCurr(clean(e.target.value))} inputMode="decimal" placeholder="—" />
        {units != null && (
          <Chip>
            {fmtUnits(units)} {unitsLabel}
          </Chip>
        )}
      </div>
    </div>
  );
}

/**
 * The reading inputs for an electricity bill: one register on a plain
 * meter; import and export, with the net units billed, on a solar net meter.
 */
export function MeterReadingsFields({
  netMetered,
  value,
  onChange,
  prefilled,
}: {
  netMetered: boolean;
  value: MeterReadingDraft;
  onChange: (next: MeterReadingDraft) => void;
  /** Which previous readings were carried over from the last bill — said under them. */
  prefilled?: { importPrev?: boolean; exportPrev?: boolean };
}) {
  const set = (k: keyof MeterReadingDraft) => (v: string) => onChange({ ...value, [k]: v });
  const { imported, exported, net } = readingsUnits(value);

  if (!netMetered) {
    return (
      <Pair
        prev={value.importPrev}
        curr={value.importCurr}
        onPrev={set("importPrev")}
        onCurr={set("importCurr")}
        prevLabel="Previous reading"
        currLabel="Current reading"
        prevHint={prefilled?.importPrev ? "Auto-filled from last bill" : null}
        units={imported}
        unitsLabel="units consumed"
      />
    );
  }

  return (
    <div className="space-y-3 rounded-md border bg-muted/20 p-2.5">
      <div>
        <div className="mb-1.5 text-xs font-medium">
          Import <span className="font-normal text-muted-foreground">· drawn from the grid</span>
        </div>
        <Pair
          prev={value.importPrev}
          curr={value.importCurr}
          onPrev={set("importPrev")}
          onCurr={set("importCurr")}
          prevLabel="Previous"
          currLabel="Current"
          prevHint={prefilled?.importPrev ? "From the last bill" : null}
          units={imported}
          unitsLabel="units imported"
        />
      </div>
      <div>
        <div className="mb-1.5 text-xs font-medium">
          Export <span className="font-normal text-muted-foreground">· solar fed into the grid</span>
        </div>
        <Pair
          prev={value.exportPrev}
          curr={value.exportCurr}
          onPrev={set("exportPrev")}
          onCurr={set("exportCurr")}
          prevLabel="Previous"
          currLabel="Current"
          prevHint={
            prefilled?.exportPrev
              ? "From the last bill"
              : value.exportPrev === ""
                ? "A new meter's export register starts at 0"
                : null
          }
          units={exported}
          unitsLabel="units exported"
        />
      </div>
      {net != null && (
        <p className="border-t pt-2 text-xs">
          {net >= 0 ? (
            <>
              <span className="font-medium">{fmtUnits(net)} units billed</span>{" "}
              <span className="text-muted-foreground">
                ({fmtUnits(imported!)} imported − {fmtUnits(exported!)} exported)
              </span>
            </>
          ) : (
            <>
              <span className="font-medium text-emerald-700 dark:text-emerald-400">
                {fmtUnits(-net)} units surplus
              </span>{" "}
              <span className="text-muted-foreground">— exported more than imported</span>
            </>
          )}
        </p>
      )}
    </div>
  );
}
