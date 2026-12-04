BEGIN;
SET LOCAL ROLE memory_migrator;
GRANT USAGE ON SCHEMA lucid_memory TO memory_runtime;
GRANT SELECT ON lucid_memory.schema_migrations TO memory_runtime;
GRANT SELECT, INSERT, UPDATE ON lucid_memory.memories TO memory_runtime;
GRANT SELECT, INSERT ON lucid_memory.add_receipts TO memory_runtime;
COMMIT;
