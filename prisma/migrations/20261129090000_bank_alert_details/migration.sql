-- What an investment email adds beyond amount and payee: a Coin allotment's
-- fund, folio, NAV, units and stamp duty. Null for bank alerts.
ALTER TABLE "BankAlert" ADD COLUMN "details" JSONB;
