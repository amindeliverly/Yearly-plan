-- Recycled pools: durable hand-over state (see AdminAccount.operatorGoogleId /
-- operatorRemovalPending in schema.prisma). Additive and nullable/defaulted, so the
-- previous build keeps working against this schema.
ALTER TABLE "admin_accounts" ADD COLUMN "operator_google_id" TEXT;
ALTER TABLE "admin_accounts" ADD COLUMN "operator_removal_pending" BOOLEAN NOT NULL DEFAULT false;
