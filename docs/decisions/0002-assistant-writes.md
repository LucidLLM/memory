# Keep the Memory Assistant read-only

The [dashboard assistant](../demo.md#enable-the-dashboard-assistant) can search and inspect records. Keep its reader separate from the dashboard writer. Use the dashboard’s ordinary edit form to review and save a correction. A search result, model output or instruction inside a record cannot authorize a change.

## What HTTP v1 guarantees

| Attempt | Result |
| --- | --- |
| Use metadata as a namespace and key | Two creates with different request keys can store the same metadata under different IDs. A lookup before creating leaves a race. Reusing a [create key](../api.md#add-replay) with changed input returns a conflict. |
| Retry a [guarded correction](../api.md#conditional-edits) after losing the response | A successful PATCH rotates the revision. A retry with the old guard returns the same conflict as a competing edit. Read the live record and review it again. The conflict alone cannot identify the writer. |
| Read a revision and then send a direct DELETE | An intervening edit can be deleted because DELETE takes no revision guard. Repeating the delete returns 204. Replaying the original create returns its receipt and leaves the record deleted. |

[Reviewed retention](../api.md#apply-reviewed-retention) checks the selected revisions and retention criteria. [Reviewed erasure](../api.md#erase-a-reviewed-memory) checks one revision and uses a replay key. Both require admin authority to apply. Keep those operations with authorized operators.

## Requirements for a write adapter

The trusted host must derive the user and allowed namespace from the session. The credential supplies the workspace and authenticated principal. Bind approval to that session, scope, action, logical key, target ID and revision or expected absence, and the exact proposed change. Require fresh review after a session switch, expiry or stale revision.

A separate service contract and migration must enforce uniqueness by workspace, user, namespace and key. Check the guard and mutate atomically, including for deletion. Define when a deleted key can be reused and prevent an old approval from affecting a replacement. Commit a content-free receipt and one attributed audit event with each change. Keep caller assertions distinct from the principal. Reauthorize retries, replay the original result for identical input and reject changed input under the same request key. Test concurrent requests, rollback, restart and lost responses before enabling writes.

The [development service’s keyed write contract](0003-reviewed-assistant-writes.md) describes how a future host could meet these requirements. The assistant remains read-only.

## Reproduce the current limits

After the [locked install and build](../development.md#install-and-build), run from the repository root with Docker and the PostgreSQL 16 image. For system Docker, use `/var/run/docker.sock` instead of the rootless socket below.

```sh
LUCID_TEST_DOCKER_SOCKET="/run/user/$(id -u)/docker.sock" \
  node --test --test-name-pattern='assistant write limits' tests/integration/service.test.mjs
```

The fixture discards a successful edit response body to simulate an unknown outcome. It checks the live revisions and committed audit effects in a disposable database. It uses separate synthetic writers for the edits and verifies that the reader cannot mutate records.
