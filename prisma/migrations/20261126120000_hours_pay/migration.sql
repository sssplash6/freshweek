-- CreateEnum
CREATE TYPE "PayrollHoursLineKind" AS ENUM ('NEW', 'MORE', 'LESS', 'REMOVED', 'REPRICE');

-- CreateEnum
CREATE TYPE "PayrollHoursAdjustmentStatus" AS ENUM ('PENDING', 'APPROVED', 'DECLINED', 'SUPERSEDED');

-- AlterTable
ALTER TABLE "PayrollPart" ADD COLUMN     "carriesHours" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "PayrollSubmission" ADD COLUMN     "hoursPay" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "hoursSalary" INTEGER;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "freshlogEmail" TEXT;

-- CreateTable
CREATE TABLE "PayrollHoursLine" (
    "id" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "sessionDate" DATE NOT NULL,
    "loggedAt" TIMESTAMP(3) NOT NULL,
    "minutes" INTEGER NOT NULL,
    "centsPerHour" INTEGER NOT NULL,
    "student" TEXT NOT NULL,
    "program" TEXT NOT NULL,
    "noShow" BOOLEAN NOT NULL,
    "extra" BOOLEAN NOT NULL,
    "disputed" BOOLEAN NOT NULL,
    "kind" "PayrollHoursLineKind" NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "PayrollHoursLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PayrollHoursAdjustment" (
    "id" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "expectedSalary" INTEGER,
    "status" "PayrollHoursAdjustmentStatus" NOT NULL DEFAULT 'PENDING',
    "amount" INTEGER,
    "decisionNote" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PayrollHoursAdjustment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PayrollHoursLine_submissionId_idx" ON "PayrollHoursLine"("submissionId");

-- CreateIndex
CREATE INDEX "PayrollHoursLine_sessionId_idx" ON "PayrollHoursLine"("sessionId");

-- CreateIndex
CREATE INDEX "PayrollHoursAdjustment_submissionId_status_idx" ON "PayrollHoursAdjustment"("submissionId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "User_freshlogEmail_key" ON "User"("freshlogEmail");

-- AddForeignKey
ALTER TABLE "PayrollHoursLine" ADD CONSTRAINT "PayrollHoursLine_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "PayrollSubmission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PayrollHoursAdjustment" ADD CONSTRAINT "PayrollHoursAdjustment_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "PayrollSubmission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PayrollHoursAdjustment" ADD CONSTRAINT "PayrollHoursAdjustment_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PayrollHoursAdjustment" ADD CONSTRAINT "PayrollHoursAdjustment_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

