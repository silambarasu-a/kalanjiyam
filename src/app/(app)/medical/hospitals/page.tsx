"use client";

import Link from "next/link";
import { useState } from "react";
import useSWR from "swr";
import { ArrowLeft, Building2, Pencil, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatDate } from "@/lib/utils";
import { fetcher } from "@/lib/swr-fetcher";
import { HOSPITAL_KINDS, HOSPITAL_KIND_LABEL, hospitalKindFromName, type HospitalKind } from "@/lib/medical";

type Hospital = {
  id: string;
  name: string;
  kind: HospitalKind;
  city: string | null;
  phone: string | null;
  notes: string | null;
  recordCount: number;
  lastVisitAt: string | null;
};

/** The workspace's hospitals, clinics, labs and pharmacies — named once, picked for every visit. */
export default function HospitalsPage() {
  const { data, isLoading, mutate } = useSWR<{ hospitals: Hospital[] }>("/api/hospitals", fetcher);
  const [editing, setEditing] = useState<Hospital | null | "new">(null);
  const [error, setError] = useState<string | null>(null);
  const hospitals = data?.hospitals ?? [];

  async function remove(h: Hospital) {
    if (!confirm(`Delete ${h.name}?`)) return;
    setError(null);
    const res = await fetch(`/api/hospitals/${h.id}`, { method: "DELETE" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) setError(body.error ?? "Couldn't delete");
    else mutate();
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <Link href="/medical" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            <ArrowLeft className="h-3 w-3" /> Medical records
          </Link>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight">Hospitals</h1>
          <p className="text-sm text-muted-foreground">
            Every hospital, clinic, lab and pharmacy you visit, named once. Checkups and bills pick from this list.
          </p>
        </div>
        <Button onClick={() => setEditing("new")} className="gap-2">
          <Plus className="h-4 w-4" /> Add hospital
        </Button>
      </div>

      {error && <p className="text-sm text-destructive">{error}</p>}
      {isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {!isLoading && hospitals.length === 0 && (
        <p className="text-sm text-muted-foreground">No hospitals yet. They are added here, or the first time a record names one.</p>
      )}
      {hospitals.length > 0 && (
        <div className="rounded-lg border bg-card divide-y">
          {hospitals.map((h) => (
            <div key={h.id} className="flex items-start justify-between gap-3 p-4">
              <div className="flex items-start gap-3">
                <Building2 className="mt-0.5 h-4 w-4 text-muted-foreground" />
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/medical/hospitals/${h.id}`} className="font-medium hover:underline">
                      {h.name}
                    </Link>
                    <span className="rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                      {HOSPITAL_KIND_LABEL[h.kind]}
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {h.recordCount === 0
                      ? "No visits yet"
                      : `${h.recordCount} visit${h.recordCount === 1 ? "" : "s"}${h.lastVisitAt ? ` · last ${formatDate(h.lastVisitAt)}` : ""}`}
                    {h.city ? ` · ${h.city}` : ""}
                    {h.phone ? ` · ${h.phone}` : ""}
                  </div>
                </div>
              </div>
              <div className="flex gap-1">
                <Button variant="ghost" size="icon" aria-label={`Edit ${h.name}`} onClick={() => setEditing(h)}>
                  <Pencil className="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Delete ${h.name}`}
                  disabled={h.recordCount > 0}
                  title={h.recordCount > 0 ? "Has visits — move or delete them first" : undefined}
                  onClick={() => remove(h)}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <HospitalDialog
        open={editing !== null}
        hospital={editing === "new" ? null : editing}
        onClose={() => setEditing(null)}
        onSaved={() => mutate()}
      />
    </div>
  );
}

export function HospitalDialog({
  open,
  hospital,
  onClose,
  onSaved,
}: {
  open: boolean;
  hospital: Hospital | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<HospitalKind | null>(null);
  const [city, setCity] = useState("");
  const [phone, setPhone] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [seeded, setSeeded] = useState<string | null>(null);
  // Seed once per open, keyed by what was opened.
  const key = open ? (hospital?.id ?? "new") : null;
  if (key && seeded !== key) {
    setSeeded(key);
    setName(hospital?.name ?? "");
    setKind(hospital?.kind ?? null);
    setCity(hospital?.city ?? "");
    setPhone(hospital?.phone ?? "");
    setNotes(hospital?.notes ?? "");
    setError(null);
  }
  if (!key && seeded) setSeeded(null);
  const shownKind = kind ?? (name.trim() ? hospitalKindFromName(name) : "HOSPITAL");

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(hospital ? `/api/hospitals/${hospital.id}` : "/api/hospitals", {
        method: hospital ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: name.trim(), kind: shownKind, city: city.trim() || null, phone: phone.trim() || null, notes: notes.trim() || null }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Failed");
        return;
      }
      if (!hospital && body.created === false) setError(null);
      onSaved();
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{hospital ? "Edit hospital" : "Add hospital"}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <label className="block">
            <span className="text-xs font-medium">Name</span>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Apollo Hospitals, Chennai" maxLength={120} autoFocus />
          </label>
          <label className="block">
            <span className="text-xs font-medium">Kind</span>
            <div className="mt-1">
              <NativeSelect
                value={shownKind}
                onChange={(k) => setKind(k as HospitalKind)}
                options={HOSPITAL_KINDS.map((k) => ({ value: k, label: HOSPITAL_KIND_LABEL[k] }))}
              />
            </div>
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="text-xs font-medium">City <span className="font-normal text-muted-foreground">(optional)</span></span>
              <Input value={city} onChange={(e) => setCity(e.target.value)} maxLength={80} />
            </label>
            <label className="block">
              <span className="text-xs font-medium">Phone <span className="font-normal text-muted-foreground">(optional)</span></span>
              <Input value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={30} inputMode="tel" />
            </label>
          </div>
          <label className="block">
            <span className="text-xs font-medium">Notes <span className="font-normal text-muted-foreground">(optional)</span></span>
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} placeholder="Doctor's name, which floor, timings…" />
          </label>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy || !name.trim()}>
            {hospital ? "Save" : "Add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
