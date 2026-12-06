-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "dns_account_id" TEXT,
ADD COLUMN     "project_id" TEXT;

-- AlterTable
ALTER TABLE "order_domains" ADD COLUMN     "dns_account_id" TEXT;

-- CreateTable
CREATE TABLE "dns_accounts" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "credentials" TEXT NOT NULL,
    "auth_type" TEXT,
    "hint" TEXT,
    "client_id" TEXT,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "last_checked_at" TIMESTAMP(3),
    "last_check_ok" BOOLEAN,
    "last_error" TEXT,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dns_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "dns_accounts_provider_active_idx" ON "dns_accounts"("provider", "active");

-- CreateIndex
CREATE INDEX "dns_accounts_client_id_idx" ON "dns_accounts"("client_id");

-- CreateIndex
CREATE INDEX "orders_project_id_idx" ON "orders"("project_id");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_dns_account_id_fkey" FOREIGN KEY ("dns_account_id") REFERENCES "dns_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_domains" ADD CONSTRAINT "order_domains_dns_account_id_fkey" FOREIGN KEY ("dns_account_id") REFERENCES "dns_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dns_accounts" ADD CONSTRAINT "dns_accounts_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

