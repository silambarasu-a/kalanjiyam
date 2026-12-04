"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import useSWR, { mutate as globalMutate } from "swr";
import { Button } from "@/components/ui/button";
import { DateInput } from "@/components/ui/date-input";
import { NativeSelect } from "@/components/ui/native-select";
import { fetcher } from "@/lib/swr-fetcher";
import { contactOptionLabel } from "@/lib/contact-label";
import {
  RECORD_KIND_LABEL,
  STAGE_LABEL,
  purposeFromCategory,
  recordLabel,
  type HospitalizationStage,
  type MedicalRecordKind,
} from "@/lib/medical";
import { AddPersonInline, HospitalSelect, NEW_HOSPITAL, PurposeSelect, type HospitalLite, type NewHospitalDraft } from "./pickers";

/** What a medical bill is tagged with: the record, and for a hospitalization its stage. */
export type MedicalTag = {
  recordId: string | null;
  kind: MedicalRecordKind | null;
  stage: HospitalizationStage;
};

export const EMPTY_MEDICAL_TAG: MedicalTag = { recordId: null, kind: null, stage: "DURING" };

type RecordRow = {
  id: string;
  kind: MedicalRecordKind;
  purpose: string;
  hospitalId: string;
  occurredAt: string;
  dischargedAt: string | null;
  patientContact: { id: string; name: string };
};

type Contact = { id: string; name: string; favorite?: boolean; relationship?: string | null };

/**
 * The transaction dialogs' medical panel: patient → hospital → checkup →
 * (for a hospitalization) stage, with a person, a hospital or a checkup
 * added right there when it isn't on the list yet. A tagged bill rolls up
 * under the record on the Medical pages.
 */
export function MedicalTagPicker({
  active,
  value,
  onChange,
  categoryName,
}: {
  /** Fetch and show; false keeps the hooks mounted but idle. */
  active: boolean;
  value: MedicalTag;
  onChange: (next: MedicalTag) => void;
  /** The expense's category, which may say what the visit was for (Dental → Dental). */
  categoryName?: string | null;
}) {
  const [patientId, setPatientId] = useState("");
  const [addingPerson, setAddingPerson] = useState(false);
  const [hospitalPick, setHospitalPick] = useState("");
  const [hospitalDraft, setHospitalDraft] = useState<NewHospitalDraft>({ name: "", kind: null });
  const [adding, setAdding] = useState(false);
  const [newKind, setNewKind] = useState<MedicalRecordKind>("CHECKUP");
  const [newPurpose, setNewPurpose] = useState("");
  const [newDate, setNewDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { data: contactsData, mutate: refreshContacts } = useSWR<{ members: Contact[] }>(active ? "/api/contacts" : null, fetcher);
  const { data: hospitalsData } = useSWR<{ hospitals: HospitalLite[] }>(active ? "/api/hospitals" : null, fetcher);
  const { data: recordsData } = useSWR<{ records: RecordRow[] }>(
    active && patientId ? `/api/medical-records?patientContactId=${patientId}` : null,
    fetcher,
  );
  // A bill already tagged (editing): learn its patient and hospital from the record.
  const { data: taggedData } = useSWR<{ record: RecordRow & { hospital: { id: string } } }>(
    active && value.recordId && !patientId ? `/api/medical-records/${value.recordId}` : null,
    fetcher,
  );
  useEffect(() => {
    const r = taggedData?.record;
    if (!r || patientId) return;
    /* eslint-disable react-hooks/set-state-in-effect -- seed the pickers from the tagged record */
    setPatientId(r.patientContact.id);
    setHospitalPick(r.hospitalId);
    /* eslint-enable react-hooks/set-state-in-effect */
    if (!value.kind) onChange({ ...value, kind: r.kind });
  }, [taggedData, patientId, value, onChange]);

  const contacts = contactsData?.members ?? [];
  const hospitals = hospitalsData?.hospitals ?? [];
  const records = recordsData?.records ?? [];
  const atHospital = hospitalPick && hospitalPick !== NEW_HOSPITAL ? records.filter((r) => r.hospitalId === hospitalPick) : [];
  const selected = records.find((r) => r.id === value.recordId) ?? null;
  const newHospital = hospitalPick === NEW_HOSPITAL;

  function pickPatient(id: string) {
    setPatientId(id);
    setHospitalPick("");
    setAdding(false);
    onChange(EMPTY_MEDICAL_TAG);
  }
  function pickHospital(id: string) {
    setHospitalPick(id);
    onChange(EMPTY_MEDICAL_TAG);
    if (id === NEW_HOSPITAL) startAdding();
    else setAdding(false);
  }
  function startAdding() {
    onChange({ recordId: null, kind: null, stage: value.stage });
    setAdding(true);
    setNewPurpose(purposeFromCategory(categoryName) ?? "");
    setNewKind("CHECKUP");
  }
  async function addRecord() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/medical-records", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          patientContactId: patientId,
          kind: newKind,
          ...(newHospital ? { hospital: { name: hospitalDraft.name.trim(), kind: hospitalDraft.kind ?? undefined } } : { hospitalId: hospitalPick }),
          purpose: newPurpose.trim(),
          occurredAt: newDate,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Couldn't add the record");
      await globalMutate((key) => typeof key === "string" && (key.startsWith("/api/medical-records") || key.startsWith("/api/hospitals")));
      if (newHospital) {
        const fresh = await fetch("/api/hospitals").then((r) => r.json()).catch(() => null);
        const h = fresh?.hospitals?.find((x: HospitalLite) => x.name.toLowerCase() === hospitalDraft.name.trim().toLowerCase());
        if (h) setHospitalPick(h.id);
        setHospitalDraft({ name: "", kind: null });
      }
      onChange({ recordId: body.id, kind: newKind, stage: "DURING" });
      setAdding(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!active) return null;
  return (
    <div className="space-y-2 rounded-md border bg-muted/30 p-3">
      <div className="text-xs font-medium">Medical</div>
      <div className="text-[10px] text-muted-foreground">
        Patient, then the hospital, then the visit this bill belongs to — it adds up under Medical Records.
      </div>
      {addingPerson ? (
        <AddPersonInline
          onCancel={() => setAddingPerson(false)}
          onAdded={async (c) => {
            await refreshContacts();
            pickPatient(c.id);
            setAddingPerson(false);
          }}
        />
      ) : (
        <div className="flex gap-2">
          <div className="min-w-0 flex-1">
            <NativeSelect
              value={patientId}
              onChange={pickPatient}
              options={contacts.map((c) => ({ value: c.id, label: contactOptionLabel(c), hint: c.relationship ?? undefined }))}
              placeholder={contacts.length ? "Patient" : "No contacts yet"}
              searchable={contacts.length > 6}
              searchPlaceholder="Search people…"
            />
          </div>
          <Button type="button" variant="outline" size="sm" className="h-10" onClick={() => setAddingPerson(true)}>
            ＋ Person
          </Button>
        </div>
      )}
      {patientId && (
        <HospitalSelect
          hospitals={hospitals}
          value={hospitalPick}
          onChange={pickHospital}
          draft={hospitalDraft}
          onDraftChange={setHospitalDraft}
          placeholder="Hospital"
        />
      )}
      {patientId && hospitalPick && !adding && (
        <div className="flex gap-2">
          <div className="min-w-0 flex-1">
            <NativeSelect
              value={value.recordId ?? ""}
              onChange={(id) => {
                const r = atHospital.find((x) => x.id === id);
                onChange({ recordId: id || null, kind: r?.kind ?? null, stage: value.stage });
              }}
              options={atHospital.map((r) => ({
                value: r.id,
                label: recordLabel(r),
                hint: r.kind === "HOSPITALIZATION" && !r.dischargedAt ? "ongoing" : undefined,
              }))}
              placeholder={atHospital.length ? "Which visit?" : newHospital ? "Add the visit" : "No visits here yet"}
              disabled={newHospital}
            />
          </div>
          <Button type="button" variant="outline" size="sm" className="h-10" onClick={startAdding}>
            ＋ Visit
          </Button>
        </div>
      )}
      {patientId && hospitalPick && adding && (
        <div className="space-y-2 rounded-md border bg-background p-2">
          <div className="grid grid-cols-2 gap-2">
            {(Object.keys(RECORD_KIND_LABEL) as MedicalRecordKind[]).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => setNewKind(k)}
                className={`rounded-md border px-2 py-1.5 text-xs ${
                  newKind === k ? "border-foreground/60 bg-muted/60 font-medium" : "text-muted-foreground hover:bg-muted/40"
                }`}
              >
                {RECORD_KIND_LABEL[k]}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-[1fr_auto] gap-2">
            <PurposeSelect value={newPurpose} onChange={setNewPurpose} />
            <DateInput value={newDate} onChange={(e) => setNewDate(e.target.value)} className="w-36" />
          </div>
          {error && <p className="text-xs text-destructive">{error}</p>}
          <div className="flex justify-end gap-2">
            {!newHospital && (
              <Button type="button" size="sm" variant="ghost" onClick={() => setAdding(false)}>
                Cancel
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              onClick={addRecord}
              disabled={busy || !newPurpose.trim() || !newDate || (newHospital && !hospitalDraft.name.trim())}
            >
              Add {RECORD_KIND_LABEL[newKind].toLowerCase()}
            </Button>
          </div>
        </div>
      )}
      {(selected?.kind ?? value.kind) === "HOSPITALIZATION" && value.recordId && (
        <NativeSelect
          value={value.stage}
          onChange={(s) => onChange({ ...value, stage: s as HospitalizationStage })}
          options={(Object.keys(STAGE_LABEL) as HospitalizationStage[]).map((s) => ({ value: s, label: STAGE_LABEL[s] }))}
        />
      )}
      {contacts.length === 0 && !addingPerson && (
        <p className="text-[11px] text-muted-foreground">
          No contacts yet — add the patient with ＋ Person, or on{" "}
          <Link href="/contacts" className="underline">
            Contacts
          </Link>
          .
        </p>
      )}
    </div>
  );
}
