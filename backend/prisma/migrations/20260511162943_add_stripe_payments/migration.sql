-- CreateEnum
CREATE TYPE "StripePaymentStatus" AS ENUM ('pending', 'paid', 'past_due', 'failed', 'cancelled', 'refunded');

-- CreateTable
CREATE TABLE "stripe_payments" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "stripe_customer_id" TEXT,
    "stripe_product_id" TEXT,
    "stripe_price_id" TEXT,
    "stripe_payment_link_id" TEXT,
    "stripe_payment_link_url" TEXT,
    "stripe_subscription_id" TEXT,
    "stripe_invoice_id" TEXT,
    "status" "StripePaymentStatus" NOT NULL DEFAULT 'pending',
    "last_paid_at" TIMESTAMP(3),
    "last_failed_at" TIMESTAMP(3),
    "failure_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stripe_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stripe_webhook_events" (
    "id" TEXT NOT NULL,
    "stripe_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "processed_at" TIMESTAMP(3),
    "error_message" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stripe_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "stripe_payments_order_id_key" ON "stripe_payments"("order_id");

-- CreateIndex
CREATE INDEX "stripe_payments_stripe_customer_id_idx" ON "stripe_payments"("stripe_customer_id");

-- CreateIndex
CREATE INDEX "stripe_payments_stripe_subscription_id_idx" ON "stripe_payments"("stripe_subscription_id");

-- CreateIndex
CREATE INDEX "stripe_payments_status_idx" ON "stripe_payments"("status");

-- CreateIndex
CREATE UNIQUE INDEX "stripe_webhook_events_stripe_id_key" ON "stripe_webhook_events"("stripe_id");

-- CreateIndex
CREATE INDEX "stripe_webhook_events_event_type_idx" ON "stripe_webhook_events"("event_type");

-- CreateIndex
CREATE INDEX "stripe_webhook_events_processed_at_idx" ON "stripe_webhook_events"("processed_at");

-- AddForeignKey
ALTER TABLE "stripe_payments" ADD CONSTRAINT "stripe_payments_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
