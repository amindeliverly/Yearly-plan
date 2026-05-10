-- CreateEnum
CREATE TYPE "AdminAccountStatus" AS ENUM ('active', 'suspended', 'decommissioned');

-- CreateEnum
CREATE TYPE "SnapshotSource" AS ENUM ('api_sync', 'manual_override', 'import');

-- CreateEnum
CREATE TYPE "ClientStatus" AS ENUM ('active', 'suspended', 'cancelled', 'pending_cancel', 'transferred');

-- CreateEnum
CREATE TYPE "EntityType" AS ENUM ('admin_account', 'client');

-- CreateEnum
CREATE TYPE "BillingCycle" AS ENUM ('monthly', 'yearly');

-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('active', 'expired', 'cancelled', 'pending_renewal');

-- CreateEnum
CREATE TYPE "JobType" AS ENUM ('provision', 'deprovision', 'transfer', 'license_sync', 'domain_add', 'domain_remove');

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('pending', 'scheduled', 'running', 'completed', 'failed', 'rolled_back', 'cancelled');

-- CreateEnum
CREATE TYPE "ActorType" AS ENUM ('staff', 'system', 'api');

-- CreateEnum
CREATE TYPE "Severity" AS ENUM ('info', 'warning', 'error', 'critical');

-- CreateEnum
CREATE TYPE "StaffRole" AS ENUM ('super_admin', 'admin', 'support', 'read_only');

-- CreateEnum
CREATE TYPE "NotificationRuleType" AS ENUM ('low_license_threshold', 'renewal_reminder', 'job_failure');

-- CreateEnum
CREATE TYPE "NotificationStatus" AS ENUM ('sent', 'failed', 'suppressed');

-- CreateTable
CREATE TABLE "admin_accounts" (
    "id" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "primary_email" TEXT NOT NULL,
    "customer_id" TEXT,
    "domain" TEXT NOT NULL,
    "impersonation_email" TEXT NOT NULL,
    "status" "AdminAccountStatus" NOT NULL DEFAULT 'active',
    "total_licenses" INTEGER NOT NULL DEFAULT 20,
    "license_synced_at" TIMESTAMP(3),
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admin_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "license_snapshots" (
    "id" TEXT NOT NULL,
    "admin_account_id" TEXT NOT NULL,
    "snapshot_time" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "total_licenses" INTEGER NOT NULL,
    "used_licenses" INTEGER NOT NULL,
    "free_licenses" INTEGER NOT NULL,
    "source" "SnapshotSource" NOT NULL DEFAULT 'api_sync',

    CONSTRAINT "license_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clients" (
    "id" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "company_name" TEXT,
    "phone" TEXT,
    "assigned_admin_id" TEXT,
    "google_user_id" TEXT,
    "primary_domain" TEXT NOT NULL,
    "status" "ClientStatus" NOT NULL DEFAULT 'active',
    "provisioned_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "client_domains" (
    "id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "admin_account_id" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "is_primary" BOOLEAN NOT NULL DEFAULT false,
    "google_domain_id" TEXT,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removed_at" TIMESTAMP(3),

    CONSTRAINT "client_domains_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscriptions" (
    "id" TEXT NOT NULL,
    "entity_type" "EntityType" NOT NULL,
    "entity_id" TEXT NOT NULL,
    "subscription_type" TEXT NOT NULL,
    "sku_id" TEXT,
    "seats_purchased" INTEGER NOT NULL,
    "billing_cycle" "BillingCycle" NOT NULL DEFAULT 'yearly',
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "renewal_date" DATE NOT NULL,
    "cost_per_seat" DECIMAL(10,4),
    "currency" CHAR(3) NOT NULL DEFAULT 'USD',
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'active',
    "google_subscription_id" TEXT,
    "auto_renew" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provisioning_jobs" (
    "id" TEXT NOT NULL,
    "job_type" "JobType" NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'pending',
    "client_id" TEXT,
    "source_admin_id" TEXT,
    "target_admin_id" TEXT,
    "initiated_by" TEXT,
    "payload" JSONB,
    "result" JSONB,
    "error_message" TEXT,
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "scheduled_for" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provisioning_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "actor_type" "ActorType" NOT NULL,
    "actor_id" TEXT,
    "actor_email" TEXT,
    "target_type" TEXT,
    "target_id" TEXT,
    "target_label" TEXT,
    "admin_account_id" TEXT,
    "ip_address" TEXT,
    "user_agent" TEXT,
    "payload" JSONB,
    "severity" "Severity" NOT NULL DEFAULT 'info',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_users" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "full_name" TEXT,
    "role" "StaffRole" NOT NULL DEFAULT 'read_only',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "last_login_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_rules" (
    "id" TEXT NOT NULL,
    "rule_type" "NotificationRuleType" NOT NULL,
    "threshold_value" INTEGER,
    "days_before" INTEGER,
    "channels" JSONB NOT NULL,
    "recipients" JSONB NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "notification_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_log" (
    "id" TEXT NOT NULL,
    "rule_id" TEXT,
    "entity_type" TEXT,
    "entity_id" TEXT,
    "channel" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "subject" TEXT,
    "body" TEXT,
    "status" "NotificationStatus" NOT NULL DEFAULT 'sent',
    "sent_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "admin_accounts_primary_email_key" ON "admin_accounts"("primary_email");

-- CreateIndex
CREATE UNIQUE INDEX "admin_accounts_domain_key" ON "admin_accounts"("domain");

-- CreateIndex
CREATE INDEX "admin_accounts_status_idx" ON "admin_accounts"("status");

-- CreateIndex
CREATE INDEX "admin_accounts_domain_idx" ON "admin_accounts"("domain");

-- CreateIndex
CREATE INDEX "license_snapshots_admin_account_id_snapshot_time_idx" ON "license_snapshots"("admin_account_id", "snapshot_time" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "clients_email_key" ON "clients"("email");

-- CreateIndex
CREATE UNIQUE INDEX "clients_primary_domain_key" ON "clients"("primary_domain");

-- CreateIndex
CREATE INDEX "clients_primary_domain_idx" ON "clients"("primary_domain");

-- CreateIndex
CREATE INDEX "clients_assigned_admin_id_idx" ON "clients"("assigned_admin_id");

-- CreateIndex
CREATE INDEX "clients_status_idx" ON "clients"("status");

-- CreateIndex
CREATE UNIQUE INDEX "client_domains_domain_key" ON "client_domains"("domain");

-- CreateIndex
CREATE INDEX "client_domains_domain_idx" ON "client_domains"("domain");

-- CreateIndex
CREATE INDEX "client_domains_client_id_idx" ON "client_domains"("client_id");

-- CreateIndex
CREATE INDEX "subscriptions_entity_type_entity_id_idx" ON "subscriptions"("entity_type", "entity_id");

-- CreateIndex
CREATE INDEX "subscriptions_renewal_date_idx" ON "subscriptions"("renewal_date");

-- CreateIndex
CREATE INDEX "subscriptions_status_idx" ON "subscriptions"("status");

-- CreateIndex
CREATE INDEX "provisioning_jobs_status_idx" ON "provisioning_jobs"("status");

-- CreateIndex
CREATE INDEX "provisioning_jobs_client_id_idx" ON "provisioning_jobs"("client_id");

-- CreateIndex
CREATE INDEX "provisioning_jobs_job_type_status_idx" ON "provisioning_jobs"("job_type", "status");

-- CreateIndex
CREATE INDEX "audit_logs_actor_id_idx" ON "audit_logs"("actor_id");

-- CreateIndex
CREATE INDEX "audit_logs_target_type_target_id_idx" ON "audit_logs"("target_type", "target_id");

-- CreateIndex
CREATE INDEX "audit_logs_event_type_idx" ON "audit_logs"("event_type");

-- CreateIndex
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs"("created_at" DESC);

-- CreateIndex
CREATE INDEX "audit_logs_admin_account_id_idx" ON "audit_logs"("admin_account_id");

-- CreateIndex
CREATE UNIQUE INDEX "staff_users_email_key" ON "staff_users"("email");

-- CreateIndex
CREATE INDEX "notification_log_entity_type_entity_id_idx" ON "notification_log"("entity_type", "entity_id");

-- CreateIndex
CREATE INDEX "notification_log_sent_at_idx" ON "notification_log"("sent_at" DESC);

-- AddForeignKey
ALTER TABLE "license_snapshots" ADD CONSTRAINT "license_snapshots_admin_account_id_fkey" FOREIGN KEY ("admin_account_id") REFERENCES "admin_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clients" ADD CONSTRAINT "clients_assigned_admin_id_fkey" FOREIGN KEY ("assigned_admin_id") REFERENCES "admin_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "client_domains" ADD CONSTRAINT "client_domains_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "client_domains" ADD CONSTRAINT "client_domains_admin_account_id_fkey" FOREIGN KEY ("admin_account_id") REFERENCES "admin_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provisioning_jobs" ADD CONSTRAINT "provisioning_jobs_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provisioning_jobs" ADD CONSTRAINT "provisioning_jobs_initiated_by_fkey" FOREIGN KEY ("initiated_by") REFERENCES "staff_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_log" ADD CONSTRAINT "notification_log_rule_id_fkey" FOREIGN KEY ("rule_id") REFERENCES "notification_rules"("id") ON DELETE SET NULL ON UPDATE CASCADE;
