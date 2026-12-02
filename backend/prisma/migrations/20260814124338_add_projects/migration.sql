-- AlterTable
ALTER TABLE "admin_accounts" ADD COLUMN     "project_id" TEXT;

-- CreateTable
CREATE TABLE "projects" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "projects_code_key" ON "projects"("code");

-- CreateIndex
CREATE UNIQUE INDEX "projects_name_key" ON "projects"("name");

-- CreateIndex
CREATE INDEX "admin_accounts_project_id_idx" ON "admin_accounts"("project_id");

-- AddForeignKey
ALTER TABLE "admin_accounts" ADD CONSTRAINT "admin_accounts_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: turn every existing free-text project name into a first-class
-- Project (codes assigned in pool-age order, PRJ-0001…), then link its pools.
INSERT INTO "projects" ("id", "code", "name", "created_at", "updated_at")
SELECT
  gen_random_uuid(),
  'PRJ-' || LPAD((ROW_NUMBER() OVER (ORDER BY MIN(a."created_at")))::text, 4, '0'),
  TRIM(a."project_name"),
  now(),
  now()
FROM "admin_accounts" a
WHERE a."project_name" IS NOT NULL AND TRIM(a."project_name") <> ''
GROUP BY TRIM(a."project_name");

UPDATE "admin_accounts" a
SET "project_id" = p."id"
FROM "projects" p
WHERE TRIM(a."project_name") = p."name";
