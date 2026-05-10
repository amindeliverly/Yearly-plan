-- Partial unique index: prevents two ACTIVE users with the same email,
-- but allows reusing an email if the previous user was deleted (cancelled).
-- Run after the prisma migration that drops the global unique constraint.

DROP INDEX IF EXISTS order_users_email_unique_active;
CREATE UNIQUE INDEX order_users_email_unique_active
  ON order_users(email)
  WHERE status <> 'deleted';
