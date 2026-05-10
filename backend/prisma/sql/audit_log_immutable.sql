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

-- Materialized view: latest license snapshot per admin
DROP MATERIALIZED VIEW IF EXISTS current_license_status;
CREATE MATERIALIZED VIEW current_license_status AS
SELECT DISTINCT ON (admin_account_id)
  admin_account_id,
  snapshot_time,
  total_licenses,
  used_licenses,
  free_licenses
FROM license_snapshots
ORDER BY admin_account_id, snapshot_time DESC;

CREATE UNIQUE INDEX idx_current_license_status_admin
  ON current_license_status(admin_account_id);
