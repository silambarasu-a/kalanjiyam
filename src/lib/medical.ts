/**
 * The medical module's shared words — what a checkup is for, what kind of
 * place a hospital is, which expense categories are medical — used by the
 * Medical pages, the transaction dialogs and the bank-alert form alike.
 */

/** What a visit was for. The list the pickers offer; anything else is typed in. */
export const MEDICAL_PURPOSES = [
  "General",
  "Fever / illness",
  "Baby",
  "Pregnancy",
  "Hair",
  "Skin",
  "Dental",
  "Eye",
  "Ortho / injury",
  "Heart / BP",
  "Diabetes / thyroid",
  "Tests / scans",
  "Surgery",
  "Vaccination",
] as const;

export const HOSPITAL_KINDS = ["HOSPITAL", "CLINIC", "LAB", "PHARMACY", "OTHER"] as const;
export type HospitalKind = (typeof HOSPITAL_KINDS)[number];

export const HOSPITAL_KIND_LABEL: Record<HospitalKind, string> = {
  HOSPITAL: "Hospital",
  CLINIC: "Clinic",
  LAB: "Lab / scans",
  PHARMACY: "Pharmacy",
  OTHER: "Other",
};

export type MedicalRecordKind = "CHECKUP" | "HOSPITALIZATION";

export const RECORD_KIND_LABEL: Record<MedicalRecordKind, string> = {
  CHECKUP: "Checkup",
  HOSPITALIZATION: "Hospitalization",
};

export type HospitalizationStage = "PRE" | "DURING" | "POST";

export const STAGE_LABEL: Record<HospitalizationStage, string> = {
  PRE: "Pre-hospitalization",
  DURING: "Hospitalization",
  POST: "Post-hospitalization",
};

type CategoryNode = { id: string; name: string; parentCategoryId?: string | null };

// Workspaces that predate the two-level tree may hold the medical
// categories flat; match those by name.
const LEGACY_MEDICAL_NAMES = new Set([
  "medical",
  "hospital",
  "doctor consultation",
  "medicines / pharmacy",
  "medicines",
  "pharmacy",
  "diagnostic / lab",
  "dental",
  "vision / eyewear",
]);

/**
 * Is this expense category anywhere inside the Medical tree (Hospital,
 * Doctor consultation, Medicines / Pharmacy, Diagnostic / Lab, Dental,
 * Vision / Eyewear, or anything the user filed under Medical)? When so the
 * dialogs offer the patient → hospital → checkup pickers.
 */
export function inMedicalCategoryTree(selected: CategoryNode | undefined, categories: CategoryNode[]): boolean {
  if (!selected) return false;
  const byId = new Map(categories.map((c) => [c.id, c]));
  let c: CategoryNode | undefined = selected;
  for (let hops = 0; c && hops < 5; hops++) {
    const n = c.name.toLowerCase();
    if (n === "medical" || n === "hospital") return true;
    c = c.parentCategoryId ? byId.get(c.parentCategoryId) : undefined;
  }
  return selected.parentCategoryId == null && LEGACY_MEDICAL_NAMES.has(selected.name.toLowerCase());
}

/** The purpose a category gives away: Dental → Dental, Vision / Eyewear → Eye, Diagnostic / Lab → Tests / scans. */
export function purposeFromCategory(categoryName: string | null | undefined): string | null {
  const n = (categoryName ?? "").toLowerCase();
  if (!n) return null;
  if (n.includes("dental")) return "Dental";
  if (n.includes("vision") || n.includes("eye")) return "Eye";
  if (n.includes("diagnostic") || n.includes("lab") || n.includes("scan")) return "Tests / scans";
  return null;
}

/** What kind of place a name describes — the same reading the migration gave existing names. */
export function hospitalKindFromName(name: string): HospitalKind {
  const n = ` ${name.toLowerCase()} `;
  if (/\b(clinic|nursing home|dr\.?|doctor|dental|dentist)\b/.test(n)) return "CLINIC";
  if (/\b(lab|labs|diagnostic|diagnostics|scan|scans|pathology)\b/.test(n)) return "LAB";
  if (/\b(pharmacy|pharma|medicals|medical shop|chemist)\b/.test(n)) return "PHARMACY";
  return "HOSPITAL";
}

/** "Checkup · Baby · 15 Jul 2026", as the pickers list a record. */
export function recordLabel(r: { kind: MedicalRecordKind; purpose: string; occurredAt: string | Date }): string {
  const d = typeof r.occurredAt === "string" ? new Date(r.occurredAt) : r.occurredAt;
  const day = d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
  return `${RECORD_KIND_LABEL[r.kind]} · ${r.purpose} · ${day}`;
}
