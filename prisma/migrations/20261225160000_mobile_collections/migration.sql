-- Dues and jars collected in the app without a sale, and deliveries that could not be made.
-- AlterTable
ALTER TABLE "delivery_orders" ADD COLUMN     "failedAt" TIMESTAMP(3),
ADD COLUMN     "failedById" TEXT,
ADD COLUMN     "failedReason" TEXT;

-- CreateTable
CREATE TABLE "mobile_collections" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "clientRequestId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "paymentId" TEXT,
    "jarEntryId" TEXT,
    "previousDue" DOUBLE PRECISION NOT NULL,
    "previousJars" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mobile_collections_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mobile_collections_paymentId_key" ON "mobile_collections"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "mobile_collections_jarEntryId_key" ON "mobile_collections"("jarEntryId");

-- CreateIndex
CREATE INDEX "mobile_collections_companyId_createdById_createdAt_idx" ON "mobile_collections"("companyId", "createdById", "createdAt");

-- CreateIndex
CREATE INDEX "mobile_collections_customerId_idx" ON "mobile_collections"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "mobile_collections_companyId_clientRequestId_key" ON "mobile_collections"("companyId", "clientRequestId");

-- AddForeignKey
ALTER TABLE "mobile_collections" ADD CONSTRAINT "mobile_collections_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mobile_collections" ADD CONSTRAINT "mobile_collections_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mobile_collections" ADD CONSTRAINT "mobile_collections_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mobile_collections" ADD CONSTRAINT "mobile_collections_jarEntryId_fkey" FOREIGN KEY ("jarEntryId") REFERENCES "jar_entries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

