-- A loan with a moratorium: disbursed now, EMIs begin months later. The first
-- instalment date is stored so the schedule (next due, maturity) is counted
-- from it. Null on existing loans: they keep "one cycle after the start".

-- AlterTable
ALTER TABLE "Loan" ADD COLUMN "firstDueDate" TIMESTAMP(3);
