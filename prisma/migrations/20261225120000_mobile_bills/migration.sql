-- Bills saved from the mobile app: retry protection, jars and the receipt snapshot.
-- CreateTable
CREATE TABLE "mobile_bills" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "clientRequestId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "method" "PaymentMode" NOT NULL,
    "received" DOUBLE PRECISION NOT NULL,
    "previousDue" DOUBLE PRECISION NOT NULL,
    "balanceAfter" DOUBLE PRECISION NOT NULL,
    "jarsGiven" INTEGER NOT NULL DEFAULT 0,
    "jarsReturned" INTEGER NOT NULL DEFAULT 0,
    "jarsAfter" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mobile_bills_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mobile_bills_invoiceId_key" ON "mobile_bills"("invoiceId");

-- CreateIndex
CREATE INDEX "mobile_bills_companyId_createdById_createdAt_idx" ON "mobile_bills"("companyId", "createdById", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "mobile_bills_companyId_clientRequestId_key" ON "mobile_bills"("companyId", "clientRequestId");

-- AddForeignKey
ALTER TABLE "mobile_bills" ADD CONSTRAINT "mobile_bills_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

