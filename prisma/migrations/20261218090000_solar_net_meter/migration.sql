-- Rooftop solar on a bidirectional (net) meter: the connection is flagged,
-- and each bill can carry the export register beside the import one.
-- Existing readings stay as they are: they are the import register.

-- AlterTable
ALTER TABLE "UtilityProvider" ADD COLUMN "netMetered" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "UtilityBill" ADD COLUMN "exportPreviousReading" DECIMAL(12,3),
ADD COLUMN "exportCurrentReading" DECIMAL(12,3),
ADD COLUMN "unitsExported" DECIMAL(12,3);
