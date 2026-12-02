-- Points / cashback used to pay part of a credit card bill.
ALTER TABLE "Transfer" ADD COLUMN     "rewardAmount" DECIMAL(14,2),
ADD COLUMN     "rewardTransactionId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Transfer_rewardTransactionId_key" ON "Transfer"("rewardTransactionId");

-- AddForeignKey
ALTER TABLE "Transfer" ADD CONSTRAINT "Transfer_rewardTransactionId_fkey" FOREIGN KEY ("rewardTransactionId") REFERENCES "Transaction"("id") ON DELETE SET NULL ON UPDATE CASCADE;
