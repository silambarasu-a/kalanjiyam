"use client";

import Link from "next/link";
import { use, useMemo, useState } from "react";
import useSWR from "swr";
import { ArrowLeft, BedDouble, Plus, Stethoscope } from "lucide-react";
import { Button } from "@/components/ui/button";
import { NavigatingCard } from "@/components/ui/navigating-card";
import { MedicalRecordDialog } from "@/components/medical/record-dialog";
import { formatDate } from "@/lib/utils";
import { fetcher } from "@/lib/swr-fetcher";
import { HOSPITAL_KIND_LABEL, RECORD_KIND_LABEL, type HospitalKind, type MedicalRecordKind } from "@/lib/medical";

type Hospital = { id: string; name: string; kind: HospitalKind; city: string | null; phone: string | null; notes: string | null };
type RecordRow = {
  id: string;
  kind: MedicalRecordKind;
  purpose: string;
  diagnosis: string | null;
  occurredAt: string;
  dischargedAt: string | null;
  patientContact: { id: string; name: string; relationship: string | null };
  transactionCount: number;
};

/** One hospital: everyone treated there, and each of their visits. */
export default function HospitalPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data: hs } = useSWR<{ hospitals: Hospital[] }>("/api/hospitals", fetcher);
  const { data, isLoading } = useSWR<{ records: RecordRow[] }>(`/api/medical-records?hospitalId=${id}`, fetcher);
  const [open, setOpen] = useState(false);
  const hospital = hs?.hospitals.find((h) => h.id === id) ?? null;
  const records = useMemo(() => data?.records ?? [], [data]);
  const byPatient = useMemo(() => {
    const m = new Map<string, { patient: RecordRow["patientContact"]; rows: RecordRow[] }>();
    for (const r of records) {
      const g = m.get(r.patientContact.id) ?? { patient: r.patientContact, rows: [] };
      g.rows.push(r);
      m.set(r.patientContact.id, g);
    }
    return [...m.values()].sort((a, b) => a.patient.name.localeCompare(b.patient.name));
  }, [records]);

  if (hs && !hospital) {
    return (
      <p className="text-sm text-muted-foreground">
        Hospital not found.{" "}
        <Link href="/medical/hospitals" className="underline">
          All hospitals
        </Link>
      </p>
    );
  }
  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <Link href="/medical/hospitals" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            <ArrowLeft className="h-3 w-3" /> All hospitals
          </Link>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight">{hospital?.name ?? "…"}</h1>
          <p className="text-sm text-muted-foreground">
            {hospital ? HOSPITAL_KIND_LABEL[hospital.kind] : ""}
            {hospital?.city ? ` · ${hospital.city}` : ""}
            {hospital?.phone ? ` · ${hospital.phone}` : ""}
            {records.length ? ` · ${records.length} visit${records.length === 1 ? "" : "s"}` : ""}
          </p>
          {hospital?.notes && <p className="mt-1 text-xs text-muted-foreground">{hospital.notes}</p>}
        </div>
        <Button onClick={() => setOpen(true)} className="gap-2">
          <Plus className="h-4 w-4" /> New visit
        </Button>
      </div>
      {isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {!isLoading && records.length === 0 && <p className="text-sm text-muted-foreground">No visits here yet.</p>}
      {byPatient.map((g) => (
        <div key={g.patient.id} className="space-y-2">
          <h2 className="text-sm font-medium">
            <Link href={`/medical/${g.patient.id}`} className="hover:underline">
              {g.patient.name}
            </Link>
            {g.patient.relationship && <span className="ml-2 text-xs font-normal text-muted-foreground">{g.patient.relationship}</span>}
          </h2>
          <div className="rounded-lg border bg-card divide-y">
            {g.rows.map((r) => {
              const Icon = r.kind === "HOSPITALIZATION" ? BedDouble : Stethoscope;
              return (
                <NavigatingCard
                  key={r.id}
                  href={`/medical/records/${r.id}`}
                  className="flex items-start justify-between gap-3 p-4 hover:bg-muted/40"
                  ariaLabel={`Open ${RECORD_KIND_LABEL[r.kind].toLowerCase()} for ${r.purpose}`}
                >
                  <div className="flex items-start gap-3">
                    <Icon className="mt-0.5 h-4 w-4 text-muted-foreground" />
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{r.purpose}</span>
                        <span className="rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                          {RECORD_KIND_LABEL[r.kind]}
                        </span>
                      </div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        {r.kind === "HOSPITALIZATION"
                          ? `Admitted ${formatDate(r.occurredAt)}${r.dischargedAt ? ` · Discharged ${formatDate(r.dischargedAt)}` : " · Ongoing"}`
                          : `Visited ${formatDate(r.occurredAt)}`}
                        {r.diagnosis ? ` · ${r.diagnosis}` : ""}
                      </div>
                    </div>
                  </div>
                  {r.transactionCount > 0 && (
                    <div className="text-right text-xs text-muted-foreground">
                      {r.transactionCount} bill{r.transactionCount === 1 ? "" : "s"}
                    </div>
                  )}
                </NavigatingCard>
              );
            })}
          </div>
        </div>
      ))}
      <MedicalRecordDialog open={open} onClose={() => setOpen(false)} hospitalId={id} />
    </div>
  );
}
