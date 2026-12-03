-- The order domains a pool_recycle task set out to remove (see MigrationTask.orderDomainIds
-- in schema.prisma): the task never removes a domain that is not listed (a client placed
-- on the pool after it). Additive, with a default (existing tasks get an empty list), so
-- the previous build keeps working against this schema.
ALTER TABLE "migration_tasks" ADD COLUMN "order_domain_ids" TEXT[] DEFAULT ARRAY[]::TEXT[];
