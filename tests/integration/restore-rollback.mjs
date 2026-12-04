import assert from "node:assert/strict";

const install = `
  BEGIN;
  CREATE SCHEMA quality_fixture_restore;
  CREATE FUNCTION quality_fixture_restore.reject_memory_index() RETURNS event_trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
  BEGIN
    IF current_user = 'memory_migrator' AND EXISTS (
      SELECT 1 FROM pg_event_trigger_ddl_commands() WHERE schema_name = 'lucid_memory'
    ) THEN
      IF (SELECT count(*) FROM lucid_memory.memories) < 2
        OR (SELECT count(*) FROM lucid_memory.add_receipts) < 2 THEN
        RAISE EXCEPTION 'quality_fixture_restore_missing_archive_data';
      END IF;
      RAISE EXCEPTION 'quality_fixture_restore_index_rejected';
    END IF;
  END;
  $$;
  REVOKE ALL ON FUNCTION quality_fixture_restore.reject_memory_index() FROM PUBLIC;
  GRANT USAGE ON SCHEMA quality_fixture_restore TO memory_migrator;
  GRANT EXECUTE ON FUNCTION quality_fixture_restore.reject_memory_index() TO memory_migrator;
  CREATE EVENT TRIGGER quality_fixture_reject_restore_index
    ON ddl_command_end WHEN TAG IN ('CREATE INDEX')
    EXECUTE FUNCTION quality_fixture_restore.reject_memory_index();
  COMMIT;
`;

const remove = `
  BEGIN;
  DROP EVENT TRIGGER quality_fixture_reject_restore_index;
  DROP FUNCTION quality_fixture_restore.reject_memory_index();
  DROP SCHEMA quality_fixture_restore;
  COMMIT;
`;

export const restoreRollbackMarker = "E12 verified: failed transactional restore left no partial schema and the original archive restored on retry.";
export const restoreFaultMarker = "Restore fault reached a Memory index after the archive rows and receipts loaded.";

export function assertRestoreFault(status, stderr) {
  assert.equal(status, 1, "Expected pg_restore to reject the injected post-data fault.");
  assert.ok(
    /^pg_restore: error: could not execute query: ERROR:[ \t]+quality_fixture_restore_index_rejected\r?$/m.test(stderr),
    "Expected the fixed post-data restore diagnostic.",
  );
}

export function assertRestoreSuccess(status) {
  assert.equal(status, 0, "Expected the verified archive restore to succeed.");
}

export function verifyRestoreRollback(sql, restore) {
  sql(install);
  let failure;
  try {
    restore();
    console.log(restoreFaultMarker);
    assert.equal(sql("SELECT to_regnamespace('lucid_memory') IS NULL;"), "t",
      "Failed transactional restore left partial Memory schema.");
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      sql(remove);
    } catch (error) {
      throw new AggregateError(failure ? [failure, error] : [error], "The restore fault fixture could not be removed.");
    }
  }
}
