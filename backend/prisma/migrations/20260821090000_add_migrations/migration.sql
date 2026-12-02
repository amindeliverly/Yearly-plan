-- CreateEnum
CREATE TYPE "MigrationRunStatus" AS ENUM ('running', 'completed', 'partial', 'failed');
CREATE TYPE "MigrationTaskStatus" AS ENUM ('pending', 'running', 'waiting', 'succeeded', 'failed');

-- CreateTable
CREATE TABLE "migration_runs" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "project_name" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'primary_swap',
    "status" "MigrationRunStatus" NOT NULL DEFAULT 'running',
    "total_tasks" INTEGER NOT NULL DEFAULT 0,
    "created_by_id" TEXT,
    "created_by_email" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "migration_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "migration_tasks" (
    "id" TEXT NOT NULL,
    "migration_run_id" TEXT NOT NULL,
    "admin_account_id" TEXT NOT NULL,
    "order_domain_id" TEXT,
    "client_domain" TEXT NOT NULL,
    "target_subdomain" TEXT,
    "status" "MigrationTaskStatus" NOT NULL DEFAULT 'pending',
    "current_step" TEXT,
    "steps" JSONB NOT NULL DEFAULT '[]',
    "error_message" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3),
    "claim_token" TEXT,
    "started_at" TIMESTAMP(3),
    "finished_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "migration_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "migration_runs_status_idx" ON "migration_runs"("status");
CREATE INDEX "migration_runs_created_at_idx" ON "migration_runs"("created_at");
CREATE INDEX "migration_tasks_status_next_attempt_at_idx" ON "migration_tasks"("status", "next_attempt_at");
CREATE INDEX "migration_tasks_migration_run_id_idx" ON "migration_tasks"("migration_run_id");
CREATE INDEX "migration_tasks_admin_account_id_idx" ON "migration_tasks"("admin_account_id");

-- AddForeignKey
ALTER TABLE "migration_tasks" ADD CONSTRAINT "migration_tasks_migration_run_id_fkey" FOREIGN KEY ("migration_run_id") REFERENCES "migration_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "migration_tasks" ADD CONSTRAINT "migration_tasks_admin_account_id_fkey" FOREIGN KEY ("admin_account_id") REFERENCES "admin_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
