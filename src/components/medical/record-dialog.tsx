"use client";

import { useEffect, useState } from "react";
import useSWR, { mutate as globalMutate } from "swr";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DateInput } from "@/components/ui/date-input";
import { NativeSelect } from "@/components/ui/native-select";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { fetcher } from "@/lib/swr-fetcher";
import { contactOptionLabel } from "@/lib/contact-label";
import { RECORD_KIND_LABEL, type MedicalRecordKind } from "@/lib/medical";
import { AddPersonInline, HospitalSelect, NEW_HOSPITAL, PurposeSelect, type HospitalLite, type NewHospitalDraft } from "./pickers";

export type { MedicalRecordKind } from "@/lib/medical";
export const KIND_LABEL = RECORD_KIND_LABEL;

/** A record the dialog edits instead of creating. */
export type EditableMedicalRecord = {
  id: string;
  kind: MedicalRecordKind;
  patientContactId: string;
  hospitalId: string;
  purpose: string;
  diagnosis: string | null;
  occurredAt: string;
  dischargedAt: string | null;
  notes: string | null;
};

type Contact = { id: string; name: string; favorite?: boolean; relationship?: string | null };

/**
 * The Medical pages' record dialog, in the order a visit happens: the
 * patient, the hospital, then the visit — a checkup or a hospitalization,
 * what it was for, when, and what was found. `patientContactId` or
 * `hospitalId` fix that step (a person's or a hospital's page); `record`
 * edits an existing one.
 */
export function MedicalRecordDialog({
  open,
  onClose,
  patientContactId,
  hospitalId,
  record,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  patientContactId?: string;
  hospitalId?: string;
  record?: EditableMedicalRecord | null;
  onSaved?: (id: string) => void;
}) {
  const { data: contactsData, mutate: refreshContacts } = useSWR<{ members: Contact[] }>(open ? "/api/contacts" : null, fetcher);
  const { data: hospitalsData } = useSWR<{ hospitals: HospitalLite[] }>(
    open ? "/api/hospitals" : null,
    fetcher,
  );
  const contacts = contactsData?.members ?? [];
  const hospitals = hospitalsData?.hospitals ?? [];

  const [kind, setKind] = useState<MedicalRecordKind>("CHECKUP");
  const [patientId, setPatientId] = useState("");
  const [addingPerson, setAddingPerson] = useState(false);
  const [hospitalPick, setHospitalPick] = useState("");
  const [hospitalDraft, setHospitalDraft] = useState<NewHospitalDraft>({ name: "", kind: null });
  const [purpose, setPurpose] = useState("");
  const [diagnosis, setDiagnosis] = useState("");
  const [occurredAt, setOccurredAt] = useState("");
  const [dischargedAt, setDischargedAt] = useState("");
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    /* eslint-disable react-hooks/set-state-in-effect -- reset form on dialog open */
    setKind(record?.kind ?? "CHECKUP");
    setPatientId(record?.patientContactId ?? patientContactId ?? "");
    setAddingPerson(false);
    setHospitalPick(record?.hospitalId ?? hospitalId ?? "");
    setHospitalDraft({ name: "", kind: null });
    setPurpose(record?.purpose ?? "");
    setDiagnosis(record?.diagnosis ?? "");
    setOccurredAt((record?.occurredAt ?? new Date().toISOString()).slice(0, 10));
    setDischargedAt(record?.dischargedAt?.slice(0, 10) ?? "");
    setNotes(record?.notes ?? "");
    setError(null);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [open, patientContactId, hospitalId, record]);

  const isHospitalization = kind === "HOSPITALIZATION";
  const newHospital = hospitalPick === NEW_HOSPITAL;
  const hospitalReady = newHospital ? hospitalDraft.name.trim().length > 0 : hospitalPick !== "";
  const ready = !!patientId && hospitalReady && purpose.trim().length > 0 && !!occurredAt;

  async function submit() {
    setError(null);
    setSubmitting(true);
    try {
      const body = {
        patientContactId: patientId,
        kind,
        ...(newHospital
          ? { hospital: { name: hospitalDraft.name.trim(), kind: hospitalDraft.kind ?? undefined } }
          : { hospitalId: hospitalPick }),
        purpose: purpose.trim(),
        diagnosis: diagnosis.trim() || null,
        occurredAt,
        dischargedAt: isHospitalization && dischargedAt ? dischargedAt : null,
        notes: notes.trim() || null,
      };
      const res = await fetch(record ? `/api/medical-records/${record.id}` : "/api/medical-records", {
        method: record ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(out.error ?? "Failed");
        return;
      }
      // Refresh every medical key — people, histories, hospitals, records.
      globalMutate((key) => typeof key === "string" && (key.startsWith("/api/medical-records") || key.startsWith("/api/hospitals")));
      onSaved?.(out.id);
      onClose();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{record ? "Edit record" : "New medical record"}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <Step n={1} label="Patient">
            {addingPerson ? (
              <AddPersonInline
                onCancel={() => setAddingPerson(false)}
                onAdded={async (c) => {
                  await refreshContacts();
                  setPatientId(c.id);
                  setAddingPerson(false);
                }}
              />
            ) : (
              <div className="flex gap-2">
                <div className="min-w-0 flex-1">
                  <NativeSelect
                    value={patientId}
                    onChange={setPatientId}
                    options={contacts.map((c) => ({
                      value: c.id,
                      label: contactOptionLabel(c),
                      hint: c.relationship ?? undefined,
                    }))}
                    placeholder={contacts.length ? "Who was treated?" : "No contacts yet"}
                    searchable={contacts.length > 6}
                    searchPlaceholder="Search people…"
                    disabled={!!patientContactId && !record}
                  />
                </div>
                {!(patientContactId && !record) && (
                  <Button type="button" variant="outline" onClick={() => setAddingPerson(true)}>
                    ＋ Person
                  </Button>
                )}
              </div>
            )}
          </Step>

          <Step n={2} label="Hospital">
            <HospitalSelect
              hospitals={hospitals}
              value={hospitalPick}
              onChange={setHospitalPick}
              draft={hospitalDraft}
              onDraftChange={setHospitalDraft}
              disabled={!!hospitalId && !record}
            />
          </Step>

          <Step n={3} label={isHospitalization ? "Hospitalization" : "Checkup"}>
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2">
                {(Object.keys(RECORD_KIND_LABEL) as MedicalRecordKind[]).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setKind(k)}
                    className={`rounded-md border px-3 py-2 text-sm ${
                      kind === k ? "border-foreground/60 bg-muted/60 font-medium" : "text-muted-foreground hover:bg-muted/40"
                    }`}
                  >
                    {RECORD_KIND_LABEL[k]}
                  </button>
                ))}
              </div>
              <label className="block">
                <span className="text-xs font-medium">What for?</span>
                <div className="mt-1">
                  <PurposeSelect value={purpose} onChange={setPurpose} />
                </div>
              </label>
              {isHospitalization ? (
                <div className="grid grid-cols-2 gap-3">
                  <label className="block">
                    <span className="text-xs font-medium">Admitted</span>
                    <DateInput value={occurredAt} onChange={(e) => setOccurredAt(e.target.value)} />
                  </label>
                  <label className="block">
                    <span className="text-xs font-medium">
                      Discharged <span className="font-normal text-muted-foreground">(blank while in hospital)</span>
                    </span>
                    <DateInput value={dischargedAt} onChange={(e) => setDischargedAt(e.target.value)} />
                  </label>
                </div>
              ) : (
                <label className="block">
                  <span className="text-xs font-medium">Visit date</span>
                  <DateInput value={occurredAt} onChange={(e) => setOccurredAt(e.target.value)} />
                </label>
              )}
              <label className="block">
                <span className="text-xs font-medium">
                  Diagnosis / what was done <span className="font-normal text-muted-foreground">(optional)</span>
                </span>
                <Input
                  value={diagnosis}
                  onChange={(e) => setDiagnosis(e.target.value)}
                  placeholder={isHospitalization ? "e.g. Knee replacement" : "e.g. Viral fever, 3 days of medicines"}
                  maxLength={200}
                />
              </label>
              <label className="block">
                <span className="text-xs font-medium">
                  Notes <span className="font-normal text-muted-foreground">(optional)</span>
                </span>
                <Input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} />
              </label>
            </div>
          </Step>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={submitting || !ready}>
            {record ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Step({ n, label, children }: { n: number; label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1 flex items-center gap-2">
        <span className="flex h-5 w-5 items-center justify-center rounded-full border text-[10px] font-medium">{n}</span>
        <span className="text-xs font-medium">{label}</span>
      </div>
      {children}
    </div>
  );
}
