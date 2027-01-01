-- Who may connect their own Claude or ChatGPT. Off for everybody, until an admin
-- turns it on for them. Every sign-in reads the whole User row, so this has to be
-- applied BEFORE the code that knows the column starts, connector on or off. The
-- code before it runs fine with the column there.
ALTER TABLE "User" ADD COLUMN "aiAccess" BOOLEAN NOT NULL DEFAULT false;

-- Whether the person asked to end the app's earlier connections, kept until the
-- code is redeemed.
ALTER TABLE "McpAuthCode" ADD COLUMN "endEarlier" BOOLEAN NOT NULL DEFAULT false;
