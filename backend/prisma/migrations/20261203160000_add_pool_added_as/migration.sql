-- The pool type a pool was added as ("ours" | "client"; see AdminAccount.addedAs in
-- schema.prisma). Nullable, with no default: every pool that exists now keeps NULL, which
-- marks it as a legacy pool whose data stays as it is. Additive, so the previous build
-- keeps working against this schema.
ALTER TABLE "admin_accounts" ADD COLUMN "added_as" TEXT;
