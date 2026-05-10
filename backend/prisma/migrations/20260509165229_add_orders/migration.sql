-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('pending', 'provisioning', 'active', 'partially_active', 'cancelled', 'expired');

-- CreateEnum
CREATE TYPE "DomainVerifyStatus" AS ENUM ('unverified', 'pending_dns', 'verifying', 'verified', 'failed');

-- CreateEnum
CREATE TYPE "OrderDomainStatus" AS ENUM ('pending_provision', 'provisioning', 'active', 'failed', 'cancelled');

-- CreateEnum
CREATE TYPE "OrderUserStatus" AS ENUM ('pending', 'active', 'failed', 'deleted');

-- DropIndex
DROP INDEX "clients_primary_domain_key";

-- AlterTable
ALTER TABLE "clients" ALTER COLUMN "primary_domain" DROP NOT NULL;

-- CreateTable
CREATE TABLE "orders" (
    "id" TEXT NOT NULL,
    "order_number" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "subscription_type" TEXT NOT NULL,
    "billing_cycle" "BillingCycle" NOT NULL DEFAULT 'yearly',
    "total_seats" INTEGER NOT NULL,
    "cost_per_seat" DECIMAL(10,4),
    "currency" CHAR(3) NOT NULL DEFAULT 'USD',
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "renewal_date" DATE NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'pending',
    "auto_renew" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_domains" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "admin_account_id" TEXT,
    "seats_requested" INTEGER NOT NULL,
    "google_domain_id" TEXT,
    "verification_token" TEXT,
    "verification_status" "DomainVerifyStatus" NOT NULL DEFAULT 'unverified',
    "verified_at" TIMESTAMP(3),
    "verify_last_error" TEXT,
    "status" "OrderDomainStatus" NOT NULL DEFAULT 'pending_provision',
    "added_at" TIMESTAMP(3),
    "removed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_domains_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_users" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "order_domain_id" TEXT NOT NULL,
    "admin_account_id" TEXT,
    "email_prefix" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "given_name" TEXT,
    "family_name" TEXT,
    "google_user_id" TEXT,
    "temp_password" TEXT,
    "status" "OrderUserStatus" NOT NULL DEFAULT 'pending',
    "provisioned_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "error_message" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "order_users_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "orders_order_number_key" ON "orders"("order_number");

-- CreateIndex
CREATE INDEX "orders_client_id_idx" ON "orders"("client_id");

-- CreateIndex
CREATE INDEX "orders_status_idx" ON "orders"("status");

-- CreateIndex
CREATE INDEX "orders_renewal_date_idx" ON "orders"("renewal_date");

-- CreateIndex
CREATE INDEX "orders_order_number_idx" ON "orders"("order_number");

-- CreateIndex
CREATE INDEX "order_domains_domain_idx" ON "order_domains"("domain");

-- CreateIndex
CREATE INDEX "order_domains_admin_account_id_idx" ON "order_domains"("admin_account_id");

-- CreateIndex
CREATE INDEX "order_domains_status_idx" ON "order_domains"("status");

-- CreateIndex
CREATE INDEX "order_domains_verification_status_idx" ON "order_domains"("verification_status");

-- CreateIndex
CREATE UNIQUE INDEX "order_domains_order_id_domain_key" ON "order_domains"("order_id", "domain");

-- CreateIndex
CREATE INDEX "order_users_email_idx" ON "order_users"("email");

-- CreateIndex
CREATE INDEX "order_users_order_id_idx" ON "order_users"("order_id");

-- CreateIndex
CREATE INDEX "order_users_order_domain_id_idx" ON "order_users"("order_domain_id");

-- CreateIndex
CREATE INDEX "order_users_status_idx" ON "order_users"("status");

-- CreateIndex
CREATE UNIQUE INDEX "order_users_email_key" ON "order_users"("email");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_domains" ADD CONSTRAINT "order_domains_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_domains" ADD CONSTRAINT "order_domains_admin_account_id_fkey" FOREIGN KEY ("admin_account_id") REFERENCES "admin_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_users" ADD CONSTRAINT "order_users_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_users" ADD CONSTRAINT "order_users_order_domain_id_fkey" FOREIGN KEY ("order_domain_id") REFERENCES "order_domains"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_users" ADD CONSTRAINT "order_users_admin_account_id_fkey" FOREIGN KEY ("admin_account_id") REFERENCES "admin_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
