-- The app's id for a booking, so a repeat after a lost reply doesn't book twice.
-- Orders from the web have none (NULLs never clash in a unique index).
ALTER TABLE "delivery_orders" ADD COLUMN "clientRequestId" TEXT;
CREATE UNIQUE INDEX "delivery_orders_companyId_clientRequestId_key" ON "delivery_orders"("companyId", "clientRequestId");
