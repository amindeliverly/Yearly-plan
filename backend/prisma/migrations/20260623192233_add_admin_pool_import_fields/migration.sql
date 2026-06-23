-- AlterTable
ALTER TABLE "admin_accounts" ADD COLUMN     "admin_created_at" TIMESTAMP(3),
ADD COLUMN     "password" TEXT,
ADD COLUMN     "project_name" TEXT,
ADD COLUMN     "project_sheet" TEXT,
ADD COLUMN     "provider" TEXT;
