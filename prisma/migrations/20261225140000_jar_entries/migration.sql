-- Jar moves (visits, damage, loss, new jars) and an optional limit per customer.
-- CreateEnum
CREATE TYPE "JarEntryType" AS ENUM ('VISIT', 'DAMAGED', 'LOST', 'ADDED');

-- AlterTable
ALTER TABLE "customers" ADD COLUMN     "jarLimit" INTEGER;

-- CreateTable
CREATE TABLE "jar_entries" (
    "id" TEXT NOT NULL,
    "type" "JarEntryType" NOT NULL,
    "date" DATE NOT NULL,
    "given" INTEGER NOT NULL DEFAULT 0,
    "collected" INTEGER NOT NULL DEFAULT 0,
    "quantity" INTEGER NOT NULL DEFAULT 0,
    "notes" TEXT,
    "customerId" TEXT,
    "driverId" TEXT,
    "invoiceId" TEXT,
    "companyId" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "jar_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "jar_entries_invoiceId_key" ON "jar_entries"("invoiceId");

-- CreateIndex
CREATE INDEX "jar_entries_companyId_date_idx" ON "jar_entries"("companyId", "date");

-- CreateIndex
CREATE INDEX "jar_entries_customerId_date_idx" ON "jar_entries"("customerId", "date");

-- AddForeignKey
ALTER TABLE "jar_entries" ADD CONSTRAINT "jar_entries_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "jar_entries" ADD CONSTRAINT "jar_entries_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "jar_entries" ADD CONSTRAINT "jar_entries_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "jar_entries" ADD CONSTRAINT "jar_entries_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "jar_entries" ADD CONSTRAINT "jar_entries_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Bring in the jars already moved by mobile bills. jarsHeld counts them already, so it stays.
INSERT INTO "jar_entries" ("id", "type", "date", "given", "collected", "customerId", "driverId", "invoiceId", "companyId", "createdById", "createdAt")
SELECT gen_random_uuid()::text, 'VISIT',
       (b."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date,
       b."jarsGiven", b."jarsReturned", i."customerId", u."id", b."invoiceId", b."companyId", u."id", b."createdAt"
FROM "mobile_bills" b
JOIN "invoices" i ON i."id" = b."invoiceId"
LEFT JOIN "users" u ON u."id" = b."createdById"
WHERE i."status" <> 'CANCELLED' AND i."customerId" IS NOT NULL AND b."jarsGiven" + b."jarsReturned" > 0;
