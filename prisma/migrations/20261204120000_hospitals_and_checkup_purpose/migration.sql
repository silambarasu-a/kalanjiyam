-- Hospitals become records of their own, and every checkup says what it was for.
--
-- Each distinct facility name a workspace typed (trimmed, case-insensitive)
-- becomes one Hospital, spelt the way it was first entered; its records
-- point at it. The purpose is read off the old free-text diagnosis where a
-- word gives it away, else "General".

CREATE TYPE "HospitalKind" AS ENUM ('HOSPITAL', 'CLINIC', 'LAB', 'PHARMACY', 'OTHER');

CREATE TABLE "Hospital" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "HospitalKind" NOT NULL DEFAULT 'HOSPITAL',
    "city" TEXT,
    "phone" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Hospital_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Hospital_workspaceId_name_key" ON "Hospital"("workspaceId", "name");

ALTER TABLE "Hospital" ADD CONSTRAINT "Hospital_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One hospital per distinct name in a workspace. A clinic-sounding name
-- is a CLINIC, a lab a LAB, a pharmacy a PHARMACY.
INSERT INTO "Hospital" ("id", "workspaceId", "name", "kind", "createdAt", "updatedAt")
SELECT
    gen_random_uuid()::text,
    r."workspaceId",
    r."name",
    CASE
        WHEN r."name" ~* '\m(clinic|nursing home|dr\.?|doctor|dental|dentist)\M' THEN 'CLINIC'::"HospitalKind"
        WHEN r."name" ~* '\m(lab|labs|diagnostic|diagnostics|scan|scans|pathology)\M' THEN 'LAB'::"HospitalKind"
        WHEN r."name" ~* '\m(pharmacy|pharma|medicals|medical shop|chemist|apollo pharmacy)\M' THEN 'PHARMACY'::"HospitalKind"
        ELSE 'HOSPITAL'::"HospitalKind"
    END,
    r."firstAt",
    CURRENT_TIMESTAMP
FROM (
    SELECT DISTINCT ON ("workspaceId", lower(trim("facilityName")))
        "workspaceId",
        trim("facilityName") AS "name",
        "createdAt" AS "firstAt"
    FROM "MedicalRecord"
    WHERE trim("facilityName") <> ''
    ORDER BY "workspaceId", lower(trim("facilityName")), "createdAt" ASC
) r;

ALTER TABLE "MedicalRecord" ADD COLUMN "hospitalId" TEXT;
ALTER TABLE "MedicalRecord" ADD COLUMN "purpose" TEXT;

UPDATE "MedicalRecord" r
SET "hospitalId" = h."id"
FROM "Hospital" h
WHERE h."workspaceId" = r."workspaceId"
  AND lower(h."name") = lower(trim(r."facilityName"));

-- A record whose facility was blank gets a placeholder hospital, so the
-- column can be required.
INSERT INTO "Hospital" ("id", "workspaceId", "name", "kind", "createdAt", "updatedAt")
SELECT DISTINCT gen_random_uuid()::text, r."workspaceId", 'Unknown hospital', 'OTHER'::"HospitalKind", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "MedicalRecord" r
WHERE r."hospitalId" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "Hospital" h WHERE h."workspaceId" = r."workspaceId" AND h."name" = 'Unknown hospital');

UPDATE "MedicalRecord" r
SET "hospitalId" = h."id"
FROM "Hospital" h
WHERE r."hospitalId" IS NULL AND h."workspaceId" = r."workspaceId" AND h."name" = 'Unknown hospital';

UPDATE "MedicalRecord"
SET "purpose" = CASE
    WHEN "diagnosis" ~* '(pregnan|antenatal|prenatal|maternity|gynaec|gynec|obstet|delivery|c-section|caesar|cesar)' THEN 'Pregnancy'
    WHEN "diagnosis" ~* '(baby|infant|newborn|child|kid|paediat|pediat|vaccin|immuni|polio|growth check)' THEN 'Baby'
    WHEN "diagnosis" ~* '(hair|scalp|dandruff|alopecia)' THEN 'Hair'
    WHEN "diagnosis" ~* '(skin|derma|acne|rash|eczema|psoria|allerg|fungal|itch)' THEN 'Skin'
    WHEN "diagnosis" ~* '(dental|dentist|tooth|teeth|root canal|cavity|braces|gum)' THEN 'Dental'
    WHEN "diagnosis" ~* '(eye|vision|optic|spectacle|cataract|retina|ophthal)' THEN 'Eye'
    WHEN "diagnosis" ~* '(fracture|ortho|knee|spine|back pain|joint|ligament|sprain|injur|accident)' THEN 'Ortho / injury'
    WHEN "diagnosis" ~* '(heart|cardi|bp\M|blood pressure|hypertens|cholesterol|ecg|angio)' THEN 'Heart / BP'
    WHEN "diagnosis" ~* '(diabet|sugar|thyroid|hba1c)' THEN 'Diabetes / thyroid'
    WHEN "diagnosis" ~* '(surgery|operation|removal|ectomy|stent|implant)' THEN 'Surgery'
    WHEN "diagnosis" ~* '(blood test|lab test|scan|x-ray|xray|mri|ct |ultrasound|report|test)' THEN 'Tests / scans'
    WHEN "diagnosis" ~* '(fever|cold|cough|flu|viral|throat|infection|headache|stomach|vomit|diarr|loose motion|dengue|malaria|typhoid)' THEN 'Fever / illness'
    ELSE 'General'
END;

ALTER TABLE "MedicalRecord" ALTER COLUMN "hospitalId" SET NOT NULL;
ALTER TABLE "MedicalRecord" ALTER COLUMN "purpose" SET NOT NULL;
ALTER TABLE "MedicalRecord" DROP COLUMN "facilityName";

CREATE INDEX "MedicalRecord_hospitalId_idx" ON "MedicalRecord"("hospitalId");

ALTER TABLE "MedicalRecord" ADD CONSTRAINT "MedicalRecord_hospitalId_fkey" FOREIGN KEY ("hospitalId") REFERENCES "Hospital"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
