-- Cross-pass lane rotation for the M7 Check reconciler.
--
-- At the legal minimum round the allowance cannot fund a cold Check row AND a
-- due recovery debt in the same pass. Serving the debt first would starve
-- ordinary work forever under a persistent backlog, and serving ordinary work
-- first starves the debt. Each rotating pass therefore gives the whole round
-- to one lane and the next pass to the other; this single row records which
-- lane was served first. No foreign keys: deleting an App must not reset the
-- rotation.
CREATE TABLE check_lane_rotation (
  id        INTEGER PRIMARY KEY CHECK (id = 1),
  last_lane TEXT NOT NULL CHECK (last_lane IN ('ordinary','owed'))
);
