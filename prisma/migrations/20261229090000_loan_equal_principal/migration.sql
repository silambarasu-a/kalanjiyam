-- Equal principal repayment: a fixed slice of principal every instalment plus
-- the interest accrued on the balance over the cycle's actual days. The new
-- enum value is appended (matches the order in schema.prisma) and the slice
-- is stored on the loan; null on every other loan.
ALTER TYPE "LoanRepaymentMode" ADD VALUE IF NOT EXISTS 'EQUAL_PRINCIPAL';

ALTER TABLE "Loan" ADD COLUMN "principalInstalment" DECIMAL(12,2);
