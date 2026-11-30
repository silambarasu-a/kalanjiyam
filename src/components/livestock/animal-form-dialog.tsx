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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DateInput } from "@/components/ui/date-input";
import { NativeSelect } from "@/components/ui/native-select";
import { DescriptionField } from "@/components/ui/description-field";
import { AmountInput } from "@/components/ui/amount-input";
import { Switch } from "@/components/ui/switch";
import { FundingSourcePicker } from "@/components/shared/funding-source-picker";
import { fundingSourceIds } from "@/lib/funding-sources";
import { mutateBalances } from "@/lib/mutate-balances";
import { cn } from "@/lib/utils";

const SEX_OPTS = [
  { value: "UNKNOWN", label: "Unknown" },
  { value: "FEMALE", label: "Female" },
  { value: "MALE", label: "Male" },
];

type Joined = "COUNTED" | "BIRTH" | "PURCHASE";

const JOINED_OPTS: { value: Joined; label: string }[] = [
  { value: "COUNTED", label: "Already counted" },
  { value: "BIRTH", label: "Born here" },
  { value: "PURCHASE", label: "Bought" },
];

type AnimalDraft = {
  id?: string;
  active?: boolean;
  tagNumber: string;
  name: string;
  sex: string;
  dob: string;
  breed: string;
  color: string;
  notes: string;
};

const EMPTY: AnimalDraft = {
  tagNumber: "",
  name: "",
  sex: "UNKNOWN",
  dob: "",
  breed: "",
  color: "",
  notes: "",
};

/**
 * Add or edit a single animal under a batch (dairy cows, named goats, a
 * breeding rooster…). A new animal says how it joined: one of the head
 * already counted gets a tag; one born here or bought also records that
 * birth / purchase, which raises the head count — so its death or sale
 * can be recorded later.
 */
export function AnimalFormDialog({
  open,
  onOpenChange,
  batchId,
  initial,
  headCount = 0,
  taggedActive = 0,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  batchId: string;
  initial?: Partial<AnimalDraft> & { id?: string };
  /** The batch's head count and how many active animals already have tags. */
  headCount?: number;
  taggedActive?: number;
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState<AnimalDraft>({
    ...EMPTY,
    ...initial,
    // The API sends a full ISO timestamp; the date field wants the day.
    dob: initial?.dob ? initial.dob.slice(0, 10) : "",
    sex: initial?.sex ?? "UNKNOWN",
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isEdit = !!initial?.id;
  // Untagged head left to tag; when there's none, the animal must be new.
  const untagged = Math.max(0, headCount - taggedActive);
  const [joined, setJoined] = useState<Joined>(untagged > 0 ? "COUNTED" : "BIRTH");
  const [joinedOn, setJoinedOn] = useState(() => new Date().toISOString().slice(0, 10));
  const [price, setPrice] = useState("");
  const [source, setSource] = useState("");
  const [active, setActive] = useState(initial?.active ?? true);
  const priceNum = Number(price) || 0;

  async function submit() {
    setError(null);
    if (!draft.tagNumber.trim())
      return setError("Tag number is required");
    if (!isEdit && joined === "PURCHASE" && priceNum > 0 && !fundingSourceIds(source).accountId && !fundingSourceIds(source).cardId)
      return setError("Pick the account it was paid from");
    setSubmitting(true);
    try {
      const url = isEdit
        ? `/api/livestock-batches/${batchId}/animals/${initial?.id}`
        : `/api/livestock-batches/${batchId}/animals`;
      const res = await fetch(url, {
        method: isEdit ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tagNumber: draft.tagNumber.trim(),
          name: draft.name.trim() || null,
          sex: draft.sex,
          dob: draft.dob || null,
          breed: draft.breed.trim() || null,
          color: draft.color.trim() || null,
          notes: draft.notes.trim() || null,
          ...(isEdit
            ? { active }
            : {
                joined,
                joinedOn: joined === "COUNTED" ? null : (joined === "BIRTH" && draft.dob ? draft.dob : joinedOn),
                price: joined === "PURCHASE" ? priceNum : null,
                ...(joined === "PURCHASE" && priceNum > 0 ? fundingSourceIds(source) : {}),
              }),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Failed to save");
        return;
      }
      onOpenChange(false);
      onSaved();
      if (!isEdit && joined === "PURCHASE" && priceNum > 0) await mutateBalances();
    } finally {
      setSubmitting(false);
    }
  }

  function set<K extends keyof AnimalDraft>(k: K, v: AnimalDraft[K]) {
    setDraft((d) => ({ ...d, [k]: v }));
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-md overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {isEdit ? "Edit animal" : "Add animal"}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-xs">Tag number</Label>
              <Input
                value={draft.tagNumber}
                onChange={(e) => set("tagNumber", e.target.value)}
                placeholder="EAR-001"
                maxLength={40}
                autoFocus
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Name (optional)</Label>
              <Input
                value={draft.name}
                onChange={(e) => set("name", e.target.value)}
                placeholder="Lakshmi"
                maxLength={80}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-xs">Sex</Label>
              <NativeSelect
                value={draft.sex}
                onChange={(v) => set("sex", v)}
                options={SEX_OPTS}
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Date of birth</Label>
              <DateInput
                value={draft.dob}
                onChange={(e) => set("dob", e.target.value)}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-xs">Breed</Label>
              <Input
                value={draft.breed}
                onChange={(e) => set("breed", e.target.value)}
                placeholder="Jersey, Boer…"
                maxLength={60}
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Color / markings</Label>
              <Input
                value={draft.color}
                onChange={(e) => set("color", e.target.value)}
                placeholder="Black, white spot…"
                maxLength={40}
              />
            </div>
          </div>

          {!isEdit && (
            <div className="space-y-2 rounded-xl border bg-muted/30 p-3">
              <Label className="text-xs">How it joined the batch</Label>
              <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1" role="radiogroup" aria-label="How it joined the batch">
                {JOINED_OPTS.map((o) => {
                  const off = o.value === "COUNTED" && untagged === 0;
                  return (
                    <button
                      key={o.value}
                      type="button"
                      role="radio"
                      aria-checked={joined === o.value}
                      disabled={off}
                      onClick={() => setJoined(o.value)}
                      className={cn(
                        "rounded-md px-2 py-1.5 text-xs font-medium transition-colors",
                        joined === o.value ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground",
                        off && "cursor-not-allowed opacity-40 hover:text-muted-foreground",
                      )}
                    >
                      {o.label}
                    </button>
                  );
                })}
              </div>
              <p className="text-[11px] text-muted-foreground">
                {joined === "COUNTED"
                  ? `Tags one of the ${headCount} head already counted (${untagged} without a tag) — the head count stays ${headCount}.`
                  : joined === "BIRTH"
                    ? `Records the birth — the head count goes to ${headCount + 1}.`
                    : `Records the purchase — the head count goes to ${headCount + 1}.`}
                {untagged === 0 && joined !== "COUNTED" && headCount > 0
                  ? headCount === 1
                    ? " The one head already has a tag."
                    : ` All ${headCount} head already have tags.`
                  : ""}
              </p>
              {joined === "BIRTH" && !draft.dob && (
                <div className="space-y-1">
                  <Label className="text-[11px]">Born on</Label>
                  <DateInput value={joinedOn} onChange={(e) => setJoinedOn(e.target.value)} />
                </div>
              )}
              {joined === "PURCHASE" && (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label className="text-[11px]">Price (₹, optional)</Label>
                      <AmountInput value={price} onChange={setPrice} placeholder="0" />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-[11px]">Bought on</Label>
                      <DateInput value={joinedOn} onChange={(e) => setJoinedOn(e.target.value)} />
                    </div>
                  </div>
                  {priceNum > 0 && (
                    <div className="space-y-1">
                      <Label className="text-[11px]">Paid from</Label>
                      <FundingSourcePicker
                        value={source}
                        onChange={setSource}
                        enabled={open}
                        direction="out"
                        kinds={["BANK", "WALLET", "CASH"]}
                        amount={priceNum}
                      />
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {isEdit && (
            <label className="flex items-start gap-3 rounded-xl border bg-muted/30 p-3">
              <Switch checked={active} onCheckedChange={setActive} className="mt-0.5" />
              <span className="text-xs">
                <span className="font-medium">In the herd</span>
                <span className="mt-0.5 block text-[11px] text-muted-foreground">
                  Turn off when it&rsquo;s gone, and keep its history. A death
                  logged under Mortality does this on its own; for a sale,
                  record it under Event so the head count drops too.
                </span>
              </span>
            </label>
          )}

          <DescriptionField
            label="Notes"
            value={draft.notes}
            onChange={(v) => set("notes", v)}
            placeholder="Lineage, temperament, anything worth remembering…"
            maxLength={500}
            rows={2}
          />

          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={submitting}>
            {submitting ? "Saving…" : isEdit ? "Save" : "Add animal"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
