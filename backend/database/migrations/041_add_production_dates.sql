-- Civil dates for a production batch, chosen by the user, so a batch entered
-- late (e.g. after month end) still counts on the day the work was done.
-- production_date: the day the batch was started (e.g. tea leaf soaked).
-- completed_date: the day its output was ready; drives the production report,
-- the dashboard and the ledger entry. NULL until the batch is completed.
-- start_date / end_date stay the real timestamps of when it was keyed in.
-- Safe to re-run.

ALTER TABLE production_batches ADD COLUMN IF NOT EXISTS production_date DATE;
ALTER TABLE production_batches ADD COLUMN IF NOT EXISTS completed_date DATE;

UPDATE production_batches
SET production_date = (COALESCE(start_date, created_at, CURRENT_TIMESTAMP) AT TIME ZONE 'Asia/Yangon')::date
WHERE production_date IS NULL;

UPDATE production_batches
SET completed_date = (end_date AT TIME ZONE 'Asia/Yangon')::date
WHERE status = 'completed' AND completed_date IS NULL AND end_date IS NOT NULL;

ALTER TABLE production_batches
  ALTER COLUMN production_date SET DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Yangon')::date;
ALTER TABLE production_batches ALTER COLUMN production_date SET NOT NULL;
