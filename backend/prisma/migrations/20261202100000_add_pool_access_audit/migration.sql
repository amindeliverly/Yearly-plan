-- Pool access audit: can the system still act in each workspace, and who lives in it.
-- Also: new orders default to manual payment (Stripe orders auto-delete when unpaid).
-- AlterTable
ALTER TABLE "admin_accounts" ADD COLUMN     "access_checked_at" TIMESTAMP(3),
ADD COLUMN     "access_error" TEXT,
ADD COLUMN     "access_status" TEXT,
ADD COLUMN     "workspace_admin_count" INTEGER,
ADD COLUMN     "workspace_domains" JSONB,
ADD COLUMN     "workspace_user_count" INTEGER;

-- AlterTable
ALTER TABLE "orders" ALTER COLUMN "payment_method" SET DEFAULT 'manual';

-- CreateTable
CREATE TABLE "pool_workspace_users" (
    "id" TEXT NOT NULL,
    "admin_account_id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "full_name" TEXT,
    "google_user_id" TEXT,
    "is_admin" BOOLEAN NOT NULL DEFAULT false,
    "is_delegated_admin" BOOLEAN NOT NULL DEFAULT false,
    "is_operator" BOOLEAN NOT NULL DEFAULT false,
    "suspended" BOOLEAN NOT NULL DEFAULT false,
    "org_unit_path" TEXT,
    "google_created_at" TIMESTAMP(3),
    "last_login_at" TIMESTAMP(3),
    "audited_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pool_workspace_users_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "pool_workspace_users_email_idx" ON "pool_workspace_users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "pool_workspace_users_admin_account_id_email_key" ON "pool_workspace_users"("admin_account_id", "email");

-- CreateIndex
CREATE INDEX "admin_accounts_access_status_idx" ON "admin_accounts"("access_status");

-- AddForeignKey
ALTER TABLE "pool_workspace_users" ADD CONSTRAINT "pool_workspace_users_admin_account_id_fkey" FOREIGN KEY ("admin_account_id") REFERENCES "admin_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Stripe orders that never got a payment link must not keep auto-suspend /
-- auto-delete timers: they would fire the moment Stripe is configured.
UPDATE "orders"
SET "scheduled_suspend_at" = NULL, "scheduled_delete_at" = NULL
WHERE "payment_method" = 'stripe'
  AND NOT EXISTS (SELECT 1 FROM "stripe_payments" sp WHERE sp."order_id" = "orders"."id");
