\getenv migration_password MEMORY_MIGRATION_PASSWORD
\getenv runtime_password MEMORY_RUNTIME_PASSWORD

BEGIN;
-- Keep password-bearing role statements out of PostgreSQL logs, including on errors.
SET LOCAL log_statement = 'none';
SET LOCAL log_min_error_statement = 'panic';
SET LOCAL log_min_duration_statement = -1;
SET LOCAL log_min_duration_sample = -1;
SET LOCAL log_transaction_sample_rate = 0;
REVOKE ALL ON DATABASE memory FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE ROLE memory_migrator LOGIN PASSWORD :'migration_password';
CREATE ROLE memory_runtime LOGIN PASSWORD :'runtime_password';
GRANT CONNECT, CREATE ON DATABASE memory TO memory_migrator;
GRANT CONNECT ON DATABASE memory TO memory_runtime;
COMMIT;
