-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('stripe', 'manual');

-- CreateEnum
CREATE TYPE "ManualPaymentGateway" AS ENUM ('bank', 'wise', 'others');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "OrderStatus" ADD VALUE 'suspended';
ALTER TYPE "OrderStatus" ADD VALUE 'pending_delete';
ALTER TYPE "OrderStatus" ADD VALUE 'deleted';

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "deal_closed_by_id" TEXT,
ADD COLUMN     "group_link" TEXT,
ADD COLUMN     "group_name" TEXT,
ADD COLUMN     "manual_billing_info" TEXT,
ADD COLUMN     "manual_payment_gateway" "ManualPaymentGateway",
ADD COLUMN     "manually_paid" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "manually_paid_at" TIMESTAMP(3),
ADD COLUMN     "payment_method" "PaymentMethod" NOT NULL DEFAULT 'stripe',
ADD COLUMN     "platform" TEXT,
ADD COLUMN     "reactivated_at" TIMESTAMP(3),
ADD COLUMN     "scheduled_delete_at" TIMESTAMP(3),
ADD COLUMN     "scheduled_suspend_at" TIMESTAMP(3),
ADD COLUMN     "suspended_at" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "orders_payment_method_idx" ON "orders"("payment_method");

-- CreateIndex
CREATE INDEX "orders_deal_closed_by_id_idx" ON "orders"("deal_closed_by_id");

-- CreateIndex
CREATE INDEX "orders_scheduled_suspend_at_idx" ON "orders"("scheduled_suspend_at");

-- CreateIndex
CREATE INDEX "orders_scheduled_delete_at_idx" ON "orders"("scheduled_delete_at");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_deal_closed_by_id_fkey" FOREIGN KEY ("deal_closed_by_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
