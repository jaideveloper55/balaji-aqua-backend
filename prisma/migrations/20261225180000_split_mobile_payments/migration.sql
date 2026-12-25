-- The mobile app can take cash and UPI together, on a bill or for old dues.
ALTER TABLE "mobile_bills" ADD COLUMN "cash" DOUBLE PRECISION, ADD COLUMN "upi" DOUBLE PRECISION;
UPDATE "mobile_bills" SET
  "cash" = CASE WHEN "method" = 'CASH' THEN "received" ELSE 0 END,
  "upi" = CASE WHEN "method" = 'UPI' THEN "received" ELSE 0 END;
ALTER TABLE "mobile_bills"
  ALTER COLUMN "cash" SET NOT NULL,
  ALTER COLUMN "upi" SET NOT NULL,
  DROP COLUMN "method",
  DROP COLUMN "received";

ALTER TABLE "payments" ADD COLUMN "mobileCollectionId" TEXT;
UPDATE "payments" p SET "mobileCollectionId" = c."id" FROM "mobile_collections" c WHERE c."paymentId" = p."id";
ALTER TABLE "mobile_collections" DROP CONSTRAINT "mobile_collections_paymentId_fkey";
DROP INDEX "mobile_collections_paymentId_key";
ALTER TABLE "mobile_collections" DROP COLUMN "paymentId";
CREATE INDEX "payments_mobileCollectionId_idx" ON "payments"("mobileCollectionId");
ALTER TABLE "payments" ADD CONSTRAINT "payments_mobileCollectionId_fkey" FOREIGN KEY ("mobileCollectionId") REFERENCES "mobile_collections"("id") ON DELETE SET NULL ON UPDATE CASCADE;
