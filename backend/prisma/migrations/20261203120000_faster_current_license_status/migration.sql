-- current_license_status (the newest license snapshot of each pool) now reads one index
-- entry per pool instead of sorting every snapshot ever taken. With 2.8 million
-- snapshots, a refresh took 10-100 s, and the license sync asks for one after every
-- pool. Same columns and rows as before. The unique index that REFRESH ... CONCURRENTLY
-- needs is created again.
-- Wait at most a minute for the view's lock rather than holding up dashboard reads
-- behind a long refresh. The deploy stops the worker and cancels running refreshes first.
SET lock_timeout = '60s';

DROP MATERIALIZED VIEW IF EXISTS current_license_status;

CREATE MATERIALIZED VIEW current_license_status AS
SELECT s.admin_account_id, s.snapshot_time, s.total_licenses, s.used_licenses, s.free_licenses
FROM admin_accounts a
CROSS JOIN LATERAL (
  SELECT ls.admin_account_id, ls.snapshot_time, ls.total_licenses, ls.used_licenses, ls.free_licenses
  FROM license_snapshots ls
  WHERE ls.admin_account_id = a.id
  ORDER BY ls.snapshot_time DESC
  LIMIT 1
) s;

CREATE UNIQUE INDEX idx_current_license_status_admin ON current_license_status (admin_account_id);
