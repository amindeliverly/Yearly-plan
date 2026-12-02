-- Phase 1: track which order user is the Google workspace super-admin.
-- The first user of each order domain is granted super-admin so the client
-- can self-manage their own domain in the Google Admin console.
ALTER TABLE "order_users" ADD COLUMN "is_workspace_admin" BOOLEAN NOT NULL DEFAULT false;
