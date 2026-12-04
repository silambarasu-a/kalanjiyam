"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect, type NativeSelectOption } from "@/components/ui/native-select";
import {
  HOSPITAL_KINDS,
  HOSPITAL_KIND_LABEL,
  MEDICAL_PURPOSES,
  hospitalKindFromName,
  type HospitalKind,
} from "@/lib/medical";

export type HospitalLite = { id: string; name: string; kind: HospitalKind };
export type NewHospitalDraft = { name: string; kind: HospitalKind | null };

export const NEW_HOSPITAL = "new";

/**
 * The hospital picker every medical form uses: the workspace's hospitals,
 * and "Add a hospital" which opens a name (and kind) right there, so a new
 * hospital is typed once and picked from then on.
 */
export function HospitalSelect({
  hospitals,
  value,
  onChange,
  draft,
  onDraftChange,
  placeholder = "Pick the hospital",
  disabled,
}: {
  hospitals: HospitalLite[];
  /** A hospital id, NEW_HOSPITAL while one is being added, or "". */
  value: string;
  onChange: (next: string) => void;
  draft: NewHospitalDraft;
  onDraftChange: (next: NewHospitalDraft) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const options: NativeSelectOption[] = [
    ...hospitals.map((h) => ({ value: h.id, label: h.name, hint: HOSPITAL_KIND_LABEL[h.kind].toLowerCase() })),
    { value: NEW_HOSPITAL, label: "＋ Add a hospital" },
  ];
  const kind = draft.kind ?? (draft.name.trim() ? hospitalKindFromName(draft.name) : "HOSPITAL");
  return (
    <div className="space-y-2">
      <NativeSelect
        value={value}
        onChange={onChange}
        options={options}
        placeholder={placeholder}
        searchable={hospitals.length > 6}
        searchPlaceholder="Search hospitals…"
        disabled={disabled}
      />
      {value === NEW_HOSPITAL && (
        <div className="grid grid-cols-[1fr_auto] gap-2">
          <Input
            value={draft.name}
            onChange={(e) => onDraftChange({ ...draft, name: e.target.value })}
            placeholder="Hospital or clinic name"
            maxLength={120}
            autoFocus
          />
          <NativeSelect
            value={kind}
            onChange={(k) => onDraftChange({ ...draft, kind: k as HospitalKind })}
            options={HOSPITAL_KINDS.map((k) => ({ value: k, label: HOSPITAL_KIND_LABEL[k] }))}
            className="w-36"
          />
        </div>
      )}
    </div>
  );
}

const OTHER = "__other__";

/** What the visit was for — a preset, or "Other…" typed in. */
export function PurposeSelect({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const presets = MEDICAL_PURPOSES as readonly string[];
  const [custom, setCustom] = useState(() => value !== "" && !presets.includes(value));
  const options: NativeSelectOption[] = [
    ...presets.map((p) => ({ value: p, label: p })),
    { value: OTHER, label: "Other…" },
  ];
  return (
    <div className="space-y-2">
      <NativeSelect
        value={custom ? OTHER : value}
        onChange={(v) => {
          if (v === OTHER) {
            setCustom(true);
            onChange("");
          } else {
            setCustom(false);
            onChange(v);
          }
        }}
        options={options}
        placeholder="What was it for?"
        disabled={disabled}
      />
      {custom && (
        <Input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="e.g. Physiotherapy"
          maxLength={60}
          autoFocus
        />
      )}
    </div>
  );
}

/**
 * A person not yet on Contacts, added without leaving the form: name and
 * who they are. Calls back with the new contact's id.
 */
export function AddPersonInline({
  onAdded,
  onCancel,
}: {
  onAdded: (contact: { id: string; name: string; relationship: string | null }) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [relationship, setRelationship] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function add() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/contacts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: name.trim(), relationship: relationship.trim() || undefined }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Couldn't add the person");
      onAdded({ id: body.id, name: name.trim(), relationship: relationship.trim() || null });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-2 rounded-md border bg-background p-2">
      <div className="grid grid-cols-[1fr_auto] gap-2">
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" maxLength={80} autoFocus />
        <Input
          value={relationship}
          onChange={(e) => setRelationship(e.target.value)}
          placeholder="Son, Amma…"
          maxLength={40}
          className="w-32"
        />
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" size="sm" onClick={add} disabled={busy || !name.trim()}>
          Add person
        </Button>
      </div>
    </div>
  );
}
