-- CreateEnum
CREATE TYPE "BankAlertStatus" AS ENUM ('PENDING', 'RECORDED', 'SKIPPED', 'IGNORED', 'DUPLICATE', 'UNPARSED');

-- CreateEnum
CREATE TYPE "BankAlertDirection" AS ENUM ('DEBIT', 'CREDIT');

-- CreateTable
CREATE TABLE "BankAlertConnection" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "telegramChatId" TEXT,
    "telegramUsername" TEXT,
    "linkCode" TEXT,
    "linkCodeExpiresAt" TIMESTAMP(3),
    "ingestTokenHash" TEXT,
    "ingestTokenHint" TEXT,
    "lastIngestAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BankAlertConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BankAlertSource" (
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "accountId" TEXT,
    "cardId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BankAlertSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BankAlert" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "sender" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "status" "BankAlertStatus" NOT NULL,
    "note" TEXT,
    "excerpt" TEXT,
    "bank" TEXT,
    "instrument" TEXT,
    "last4" TEXT,
    "sourceKey" TEXT,
    "direction" "BankAlertDirection",
    "amount" DECIMAL(12,2),
    "occurredOn" TIMESTAMP(3),
    "counterparty" TEXT,
    "reference" TEXT,
    "channel" TEXT,
    "isRefund" BOOLEAN NOT NULL DEFAULT false,
    "accountId" TEXT,
    "cardId" TEXT,
    "telegramMessageId" INTEGER,
    "sourceOptions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "categoryOptions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "transactionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BankAlert_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BankAlertConnection_telegramChatId_key" ON "BankAlertConnection"("telegramChatId");

-- CreateIndex
CREATE UNIQUE INDEX "BankAlertConnection_linkCode_key" ON "BankAlertConnection"("linkCode");

-- CreateIndex
CREATE UNIQUE INDEX "BankAlertConnection_ingestTokenHash_key" ON "BankAlertConnection"("ingestTokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "BankAlertConnection_workspaceId_userId_key" ON "BankAlertConnection"("workspaceId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "BankAlertSource_connectionId_sourceKey_key" ON "BankAlertSource"("connectionId", "sourceKey");

-- CreateIndex
CREATE UNIQUE INDEX "BankAlert_transactionId_key" ON "BankAlert"("transactionId");

-- CreateIndex
CREATE INDEX "BankAlert_workspaceId_status_receivedAt_idx" ON "BankAlert"("workspaceId", "status", "receivedAt");

-- CreateIndex
CREATE INDEX "BankAlert_connectionId_telegramMessageId_idx" ON "BankAlert"("connectionId", "telegramMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "BankAlert_connectionId_messageId_key" ON "BankAlert"("connectionId", "messageId");

-- AddForeignKey
ALTER TABLE "BankAlertConnection" ADD CONSTRAINT "BankAlertConnection_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankAlertConnection" ADD CONSTRAINT "BankAlertConnection_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankAlertSource" ADD CONSTRAINT "BankAlertSource_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "BankAlertConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankAlertSource" ADD CONSTRAINT "BankAlertSource_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankAlertSource" ADD CONSTRAINT "BankAlertSource_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "Card"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankAlert" ADD CONSTRAINT "BankAlert_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankAlert" ADD CONSTRAINT "BankAlert_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "BankAlertConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankAlert" ADD CONSTRAINT "BankAlert_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankAlert" ADD CONSTRAINT "BankAlert_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "Card"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankAlert" ADD CONSTRAINT "BankAlert_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE SET NULL ON UPDATE CASCADE;

