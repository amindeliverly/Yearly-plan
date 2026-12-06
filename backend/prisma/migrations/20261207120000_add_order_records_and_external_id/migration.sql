-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "external_id" TEXT;

-- CreateTable
CREATE TABLE "order_domain_records" (
    "id" TEXT NOT NULL,
    "order_domain_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "priority" INTEGER,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "note" TEXT,
    "previous_value" TEXT,
    "dns_account_id" TEXT,
    "provider_record_id" TEXT,
    "added_by_us" BOOLEAN NOT NULL DEFAULT false,
    "added_at" TIMESTAMP(3),
    "checked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "order_domain_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "order_domain_records_state_idx" ON "order_domain_records"("state");

-- CreateIndex
CREATE UNIQUE INDEX "order_domain_records_order_domain_id_kind_key" ON "order_domain_records"("order_domain_id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "orders_external_id_key" ON "orders"("external_id");

-- AddForeignKey
ALTER TABLE "order_domain_records" ADD CONSTRAINT "order_domain_records_order_domain_id_fkey" FOREIGN KEY ("order_domain_id") REFERENCES "order_domains"("id") ON DELETE CASCADE ON UPDATE CASCADE;

