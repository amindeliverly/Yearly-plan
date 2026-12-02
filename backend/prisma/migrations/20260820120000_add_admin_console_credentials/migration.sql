-- Browser-automation (Change primary domain) credentials, per admin.
-- All nullable; the service falls back to impersonation_email / password.
ALTER TABLE "admin_accounts"
  ADD COLUMN "console_email" TEXT,
  ADD COLUMN "console_password" TEXT,
  ADD COLUMN "recovery_email" TEXT;
