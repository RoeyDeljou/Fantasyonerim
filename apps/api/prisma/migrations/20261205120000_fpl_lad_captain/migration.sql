-- FPL Lad auto captain. Additive: two new tables only. The previous release (still serving during a deploy) never
-- touches them.
CREATE TABLE "FplLadCaptainConfig" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "teamId" INTEGER NOT NULL DEFAULT 28060,
    "guestTokenEnc" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FplLadCaptainConfig_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "FplLadCaptainRun" (
    "event" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "source" TEXT,
    "askedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "answer" TEXT,
    "playerId" INTEGER,
    "playerName" TEXT,
    "creditsBalance" INTEGER,
    "lastError" TEXT,
    "usersNotifiedAt" TIMESTAMP(3),
    "adminNotifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FplLadCaptainRun_pkey" PRIMARY KEY ("event")
);
