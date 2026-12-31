-- HR: workers, attendance, leave, overtime, advances and salary. Only adds new tables.
-- CreateEnum
CREATE TYPE "WorkType" AS ENUM ('FULL_TIME', 'PART_TIME', 'CONTRACT', 'DAILY_WAGE');

-- CreateEnum
CREATE TYPE "PayType" AS ENUM ('MONTHLY', 'DAILY');

-- CreateEnum
CREATE TYPE "AttendanceStatus" AS ENUM ('PRESENT', 'HALF_DAY', 'LEAVE', 'ABSENT');

-- CreateEnum
CREATE TYPE "LeaveType" AS ENUM ('CASUAL', 'SICK', 'UNPAID');

-- CreateEnum
CREATE TYPE "LeaveStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "OvertimeStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'PAID');

-- CreateEnum
CREATE TYPE "AdvanceType" AS ENUM ('SALARY', 'LOAN');

-- CreateEnum
CREATE TYPE "SalaryPaymentMode" AS ENUM ('BANK', 'UPI', 'CASH', 'CHEQUE');

-- CreateTable
CREATE TABLE "employees" (
    "id" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "altPhone" TEXT,
    "email" TEXT,
    "address" TEXT,
    "fatherName" TEXT,
    "dob" DATE,
    "gender" "Gender",
    "bloodGroup" TEXT,
    "emergencyName" TEXT,
    "emergencyRelation" TEXT,
    "emergencyPhone" TEXT,
    "job" TEXT NOT NULL,
    "designation" TEXT,
    "workType" "WorkType" NOT NULL DEFAULT 'FULL_TIME',
    "joinedOn" DATE NOT NULL,
    "leftOn" DATE,
    "vehicle" TEXT,
    "payType" "PayType" NOT NULL DEFAULT 'MONTHLY',
    "payRate" DECIMAL(12,2) NOT NULL,
    "hra" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "conveyance" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "food" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "pf" BOOLEAN NOT NULL DEFAULT false,
    "bankAccount" TEXT,
    "ifsc" TEXT,
    "upiId" TEXT,
    "aadhaar" TEXT,
    "pan" TEXT,
    "licence" TEXT,
    "licenceExpiry" DATE,
    "policeVerified" BOOLEAN NOT NULL DEFAULT false,
    "leaveBalance" INTEGER NOT NULL DEFAULT 0,
    "companyId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attendance_marks" (
    "employeeId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "status" "AttendanceStatus" NOT NULL,
    "checkIn" TEXT,
    "checkOut" TEXT,
    "note" TEXT,
    "companyId" TEXT NOT NULL,
    "markedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "attendance_marks_pkey" PRIMARY KEY ("employeeId","date")
);

-- CreateTable
CREATE TABLE "leave_requests" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "type" "LeaveType" NOT NULL,
    "fromDate" DATE NOT NULL,
    "toDate" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "LeaveStatus" NOT NULL DEFAULT 'PENDING',
    "usedDays" INTEGER NOT NULL DEFAULT 0,
    "companyId" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "leave_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "overtime_entries" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "hours" DECIMAL(4,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "OvertimeStatus" NOT NULL DEFAULT 'PENDING',
    "hourlyRate" INTEGER,
    "companyId" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "overtime_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "salary_advances" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "type" "AdvanceType" NOT NULL,
    "amount" INTEGER NOT NULL,
    "monthly" INTEGER NOT NULL,
    "startMonth" TEXT NOT NULL,
    "givenOn" DATE NOT NULL,
    "reason" TEXT,
    "companyId" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "salary_advances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "salary_adjustments" (
    "employeeId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "bonus" INTEGER NOT NULL DEFAULT 0,
    "cut" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "salary_adjustments_pkey" PRIMARY KEY ("employeeId","month")
);

-- CreateTable
CREATE TABLE "salary_payments" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "mode" "SalaryPaymentMode" NOT NULL,
    "paidOn" DATE NOT NULL,
    "slip" JSONB NOT NULL,
    "companyId" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "salary_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "salary_advance_cuts" (
    "paymentId" TEXT NOT NULL,
    "advanceId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,

    CONSTRAINT "salary_advance_cuts_pkey" PRIMARY KEY ("paymentId","advanceId")
);

-- CreateIndex
CREATE UNIQUE INDEX "employees_companyId_seq_key" ON "employees"("companyId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "employees_companyId_phone_key" ON "employees"("companyId", "phone");

-- CreateIndex
CREATE INDEX "attendance_marks_companyId_date_idx" ON "attendance_marks"("companyId", "date");

-- CreateIndex
CREATE INDEX "leave_requests_companyId_status_fromDate_idx" ON "leave_requests"("companyId", "status", "fromDate");

-- CreateIndex
CREATE INDEX "leave_requests_employeeId_fromDate_idx" ON "leave_requests"("employeeId", "fromDate");

-- CreateIndex
CREATE INDEX "overtime_entries_companyId_date_idx" ON "overtime_entries"("companyId", "date");

-- CreateIndex
CREATE INDEX "overtime_entries_employeeId_date_idx" ON "overtime_entries"("employeeId", "date");

-- CreateIndex
CREATE INDEX "salary_advances_companyId_idx" ON "salary_advances"("companyId");

-- CreateIndex
CREATE INDEX "salary_advances_employeeId_idx" ON "salary_advances"("employeeId");

-- CreateIndex
CREATE INDEX "salary_payments_companyId_month_idx" ON "salary_payments"("companyId", "month");

-- CreateIndex
CREATE UNIQUE INDEX "salary_payments_employeeId_month_key" ON "salary_payments"("employeeId", "month");

-- CreateIndex
CREATE INDEX "salary_advance_cuts_advanceId_idx" ON "salary_advance_cuts"("advanceId");

-- AddForeignKey
ALTER TABLE "employees" ADD CONSTRAINT "employees_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_marks" ADD CONSTRAINT "attendance_marks_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "overtime_entries" ADD CONSTRAINT "overtime_entries_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "salary_advances" ADD CONSTRAINT "salary_advances_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "salary_adjustments" ADD CONSTRAINT "salary_adjustments_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "salary_payments" ADD CONSTRAINT "salary_payments_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "salary_advance_cuts" ADD CONSTRAINT "salary_advance_cuts_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "salary_payments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "salary_advance_cuts" ADD CONSTRAINT "salary_advance_cuts_advanceId_fkey" FOREIGN KEY ("advanceId") REFERENCES "salary_advances"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

