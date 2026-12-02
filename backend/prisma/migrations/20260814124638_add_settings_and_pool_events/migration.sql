-- AlterTable
ALTER TABLE "admin_accounts" ADD COLUMN     "idle_since" TIMESTAMP(3),
ADD COLUMN     "is_placeholder" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "placeholder_domain" TEXT,
ADD COLUMN     "placeholder_email" TEXT;

-- CreateTable
CREATE TABLE "settings" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "settings_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "admin_pool_events" (
    "id" TEXT NOT NULL,
    "admin_account_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "project_name" TEXT,
    "client_label" TEXT,
    "admin_email" TEXT,
    "detail" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_pool_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "admin_pool_events_admin_account_id_idx" ON "admin_pool_events"("admin_account_id");

-- CreateIndex
CREATE INDEX "admin_pool_events_created_at_idx" ON "admin_pool_events"("created_at");

-- AddForeignKey
ALTER TABLE "admin_pool_events" ADD CONSTRAINT "admin_pool_events_admin_account_id_fkey" FOREIGN KEY ("admin_account_id") REFERENCES "admin_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
