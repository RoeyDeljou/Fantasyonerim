-- A roundup built when every fixture of the GW is finished but before FPL marks the event data-checked; the
-- gameweek_roundup job rebuilds it once the check is in. Existing rows were built after the check.

-- AlterTable
ALTER TABLE "GameweekRoundup" ADD COLUMN     "preCheck" BOOLEAN NOT NULL DEFAULT false;
