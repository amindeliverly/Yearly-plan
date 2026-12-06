# Environment for backend/tests (sourced by run-tests.sh). Local services only:
# a scratch Postgres database and Redis db 11. Never point this at production.
export NODE_ENV=test
# TEST_DB / TEST_REDIS_DB let parallel runs use separate scratch stores.
export TEST_DB="${TEST_DB:-alms_test_dns}"
export DATABASE_URL="postgresql://$(whoami)@localhost:5432/${TEST_DB}"
export REDIS_URL="redis://localhost:6379/${TEST_REDIS_DB:-11}"
export JWT_SECRET="test-secret-test-secret-123456"
export GOOGLE_OAUTH_CLIENT_ID="test"
export GOOGLE_OAUTH_CLIENT_SECRET="test"
export GOOGLE_OAUTH_REDIRECT_URI="http://localhost:5173/auth/callback"
export DATA_ENCRYPTION_KEY="0000000000000000000000000000000000000000000000000000000000000001"
export LOG_LEVEL=warn
