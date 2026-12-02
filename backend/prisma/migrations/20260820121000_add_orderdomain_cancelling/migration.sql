-- Deferred-cancellation state: a primary client domain awaiting the async
-- primary-domain swap (system sub-domain verification + browser automation)
-- before it can be deleted. A worker retries these until they finish.
ALTER TYPE "OrderDomainStatus" ADD VALUE IF NOT EXISTS 'cancelling' BEFORE 'failed';
