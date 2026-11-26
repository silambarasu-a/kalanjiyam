-- AlterEnum
ALTER TYPE "BankAlertStatus" ADD VALUE 'ALREADY_RECORDED';

-- AlterTable
ALTER TABLE "BankAlert" ADD COLUMN     "resolvedAt" TIMESTAMP(3),
ADD COLUMN     "skipReason" TEXT;
