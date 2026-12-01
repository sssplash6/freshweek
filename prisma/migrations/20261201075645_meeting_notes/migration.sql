-- CreateEnum
CREATE TYPE "MeetingNoteStatus" AS ENUM ('RECORDING', 'PROCESSING', 'READY', 'FAILED');

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'MEETING';

-- CreateTable
CREATE TABLE "MeetingNote" (
    "id" TEXT NOT NULL,
    "title" TEXT,
    "createdById" TEXT,
    "status" "MeetingNoteStatus" NOT NULL DEFAULT 'RECORDING',
    "error" TEXT,
    "durationMs" INTEGER NOT NULL DEFAULT 0,
    "report" JSONB,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MeetingNote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MeetingNoteAttendee" (
    "id" TEXT NOT NULL,
    "meetingNoteId" TEXT NOT NULL,
    "userId" TEXT,
    "email" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MeetingNoteAttendee_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MeetingNotePiece" (
    "id" TEXT NOT NULL,
    "meetingNoteId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "mimeType" TEXT NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "audio" BYTEA,
    "transcript" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MeetingNotePiece_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MeetingNoteTodo" (
    "id" TEXT NOT NULL,
    "meetingNoteId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "ownerName" TEXT,
    "suggestedUserId" TEXT,
    "due" TIMESTAMP(3),
    "assignedTaskId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MeetingNoteTodo_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MeetingNote_createdAt_idx" ON "MeetingNote"("createdAt");

-- CreateIndex
CREATE INDEX "MeetingNoteAttendee_userId_idx" ON "MeetingNoteAttendee"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "MeetingNoteAttendee_meetingNoteId_userId_key" ON "MeetingNoteAttendee"("meetingNoteId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "MeetingNoteAttendee_meetingNoteId_email_key" ON "MeetingNoteAttendee"("meetingNoteId", "email");

-- CreateIndex
CREATE UNIQUE INDEX "MeetingNotePiece_meetingNoteId_seq_key" ON "MeetingNotePiece"("meetingNoteId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "MeetingNoteTodo_assignedTaskId_key" ON "MeetingNoteTodo"("assignedTaskId");

-- CreateIndex
CREATE INDEX "MeetingNoteTodo_meetingNoteId_position_idx" ON "MeetingNoteTodo"("meetingNoteId", "position");

-- AddForeignKey
ALTER TABLE "MeetingNote" ADD CONSTRAINT "MeetingNote_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MeetingNoteAttendee" ADD CONSTRAINT "MeetingNoteAttendee_meetingNoteId_fkey" FOREIGN KEY ("meetingNoteId") REFERENCES "MeetingNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MeetingNoteAttendee" ADD CONSTRAINT "MeetingNoteAttendee_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MeetingNotePiece" ADD CONSTRAINT "MeetingNotePiece_meetingNoteId_fkey" FOREIGN KEY ("meetingNoteId") REFERENCES "MeetingNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MeetingNoteTodo" ADD CONSTRAINT "MeetingNoteTodo_meetingNoteId_fkey" FOREIGN KEY ("meetingNoteId") REFERENCES "MeetingNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MeetingNoteTodo" ADD CONSTRAINT "MeetingNoteTodo_suggestedUserId_fkey" FOREIGN KEY ("suggestedUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MeetingNoteTodo" ADD CONSTRAINT "MeetingNoteTodo_assignedTaskId_fkey" FOREIGN KEY ("assignedTaskId") REFERENCES "AssignedTask"("id") ON DELETE SET NULL ON UPDATE CASCADE;
