-- CreateTable
CREATE TABLE "MeetingNoteFile" (
    "id" TEXT NOT NULL,
    "meetingNoteId" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "bytes" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MeetingNoteFile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MeetingNoteFile_meetingNoteId_key" ON "MeetingNoteFile"("meetingNoteId");

-- AddForeignKey
ALTER TABLE "MeetingNoteFile" ADD CONSTRAINT "MeetingNoteFile_meetingNoteId_fkey" FOREIGN KEY ("meetingNoteId") REFERENCES "MeetingNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
