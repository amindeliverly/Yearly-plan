-- Audit log is append-only. Block UPDATE and DELETE at the database level.
-- Run this AFTER `prisma migrate` creates the audit_logs table.

CREATE OR REPLACE FUNCTION prevent_audit_log_modification()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only — % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_logs_no_update ON audit_logs;
CREATE TRIGGER audit_logs_no_update
  BEFORE UPDATE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_modification();

DROP TRIGGER IF EXISTS audit_logs_no_delete ON audit_logs;
CREATE TRIGGER audit_logs_no_delete
  BEFORE DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_modification();

-- Materialized view: latest license snapshot per admin (one index entry per pool, not a
-- sort of every snapshot; same definition as migration 20261203120000)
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

CREATE UNIQUE INDEX idx_current_license_status_admin
  ON current_license_status(admin_account_id);
