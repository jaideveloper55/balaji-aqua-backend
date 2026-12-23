-- CreateEnum
CREATE TYPE "ProductionShift" AS ENUM ('MORNING', 'EVENING', 'NIGHT');

-- CreateEnum
CREATE TYPE "ProductionStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED', 'HALTED');

-- CreateEnum
CREATE TYPE "QualityResult" AS ENUM ('PENDING', 'PASS', 'FAIL');

-- CreateTable
CREATE TABLE "production_batches" (
    "id" TEXT NOT NULL,
    "batchNo" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "shift" "ProductionShift" NOT NULL,
    "product" TEXT NOT NULL,
    "operator" TEXT NOT NULL,
    "targetUnits" INTEGER NOT NULL,
    "producedUnits" INTEGER NOT NULL DEFAULT 0,
    "wastageUnits" INTEGER NOT NULL DEFAULT 0,
    "inputLitres" DECIMAL(12,2) NOT NULL,
    "outputLitres" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "rawWaterCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "electricityCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "laborCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "packagingCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "chemicalsCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "maintenanceCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "othersCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "totalCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "costPerUnit" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "status" "ProductionStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "quality" "QualityResult" NOT NULL DEFAULT 'PENDING',
    "remarks" TEXT,
    "haltReason" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "companyId" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "production_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "production_quality_checks" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "tds" DOUBLE PRECISION NOT NULL,
    "ph" DOUBLE PRECISION NOT NULL,
    "temperature" DOUBLE PRECISION NOT NULL,
    "hardness" DOUBLE PRECISION NOT NULL,
    "chlorine" DOUBLE PRECISION NOT NULL,
    "result" "QualityResult" NOT NULL,
    "inspector" TEXT NOT NULL,
    "remarks" TEXT,
    "companyId" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "production_quality_checks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "production_batches_companyId_date_idx" ON "production_batches"("companyId", "date");

-- CreateIndex
CREATE INDEX "production_batches_companyId_status_date_idx" ON "production_batches"("companyId", "status", "date");

-- CreateIndex
CREATE UNIQUE INDEX "production_batches_companyId_batchNo_key" ON "production_batches"("companyId", "batchNo");

-- CreateIndex
CREATE INDEX "production_quality_checks_companyId_date_idx" ON "production_quality_checks"("companyId", "date");

-- CreateIndex
CREATE INDEX "production_quality_checks_batchId_date_idx" ON "production_quality_checks"("batchId", "date");

-- AddForeignKey
ALTER TABLE "production_batches" ADD CONSTRAINT "production_batches_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_batches" ADD CONSTRAINT "production_batches_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_quality_checks" ADD CONSTRAINT "production_quality_checks_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "production_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_quality_checks" ADD CONSTRAINT "production_quality_checks_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_quality_checks" ADD CONSTRAINT "production_quality_checks_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

