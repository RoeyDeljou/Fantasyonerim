-- The FPL Lad captain is automatic-only (owner's rule, Dec 2026): an admin can no longer choose it. Data fix for the
-- one an admin chose by mistake: only for the LATEST captain battle (max event) and only when that GW's FPL Lad
-- captain was set by an admin (FplLadCaptainRun status 'manual' / source 'admin'):
--   1. its FPL_LAD row goes back to "not picked yet" (PLAYER, no player, no team);
--   2. the GW is dropped from the fpl_lad_captain job's "done" list (and its pending retry) and its FplLadCaptainRun
--      row is deleted (last: it is what the statements above match on), so the job asks Alfie again in the window
--      before the deadline.
-- Earlier GWs are never touched. Nothing matches → no-op (a second run is a no-op too). Data only: no schema change,
-- so the previous release (still serving during a deploy) is unaffected. Plain statements (no DO block): the
-- migration test in tests/captainBattle.test.ts replays every migration statement by statement.

UPDATE "CaptainBattleEntry" AS e
SET "source" = 'PLAYER', "playerId" = NULL, "entryId" = NULL
FROM "CaptainBattle" AS b
WHERE e."battleId" = b."id"
  AND e."kind" = 'FPL_LAD'
  AND b."event" = (SELECT MAX("event") FROM "CaptainBattle")
  AND EXISTS (
    SELECT 1 FROM "FplLadCaptainRun" AS r
    WHERE r."event" = b."event" AND (r."status" = 'manual' OR r."source" = 'admin')
  );

UPDATE "JobLease" AS j
SET "state" = jsonb_set(
  j."state",
  '{done}',
  COALESCE(
    (
      SELECT jsonb_agg(d)
      FROM jsonb_array_elements(j."state" -> 'done') AS d
      WHERE d <> to_jsonb((SELECT MAX("event") FROM "CaptainBattle"))
    ),
    '[]'::jsonb
  )
)
WHERE j."name" = 'fpl_lad_captain'
  AND jsonb_typeof(j."state" -> 'done') = 'array'
  AND EXISTS (
    SELECT 1 FROM "FplLadCaptainRun" AS r
    WHERE r."event" = (SELECT MAX("event") FROM "CaptainBattle")
      AND (r."status" = 'manual' OR r."source" = 'admin')
  );

UPDATE "JobLease" AS j
SET "state" = jsonb_set(j."state", '{retry}', 'null'::jsonb)
WHERE j."name" = 'fpl_lad_captain'
  AND jsonb_typeof(j."state" -> 'retry') = 'object'
  AND j."state" -> 'retry' -> 'event' = to_jsonb((SELECT MAX("event") FROM "CaptainBattle"))
  AND EXISTS (
    SELECT 1 FROM "FplLadCaptainRun" AS r
    WHERE r."event" = (SELECT MAX("event") FROM "CaptainBattle")
      AND (r."status" = 'manual' OR r."source" = 'admin')
  );

DELETE FROM "FplLadCaptainRun"
WHERE "event" = (SELECT MAX("event") FROM "CaptainBattle")
  AND ("status" = 'manual' OR "source" = 'admin');
