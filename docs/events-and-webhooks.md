# Events and webhooks

Phase 1 exposes synchronous operations and durable write receipts. Event delivery belongs to a later milestone. Applications can rely on synchronous results while it is pending.

## Planned durable events

Every event carries a versioned type, event ID, occurrence time, owning workspace, user and a command or operation correlation identifier when applicable. Define the envelope and payloads in the [runtime contracts](contracts.md) together with publication and compatibility tests. Catalogue actual supported events in [the event catalog](event-catalog.md).

Write an event and its outbox entry in the same transaction as an accepted state change. A replay of an existing receipt does not emit new events. Reads and replay enforce trusted scope and use opaque cursor positions. A future worker uses persisted lease ownership and fencing. Retries use bounded backoff and record terminal delivery visibility. Failures cannot undo a previously accepted and committed memory command.

## Planned delivery

Start with an authenticated, authorized list or replay surface. Add signed webhooks once stable event types, delivery persistence and a recipient verification example are ready. Use TLS, bounded payloads, a signed timestamp, a key ID supporting rotation and an event ID a receiver can deduplicate. Document ordering per destination or stream where guaranteed, delivery of duplicates, timestamp tolerance, retention and visible cursor expiry. Keep text and metadata out of default event payloads.

Before adding operator-configurable webhook endpoints, design outbound endpoint validation, network restrictions, redirect policy and delivery timeouts. Require integration tests with a controlled receiver, replay after a service restart and a failed delivery that later succeeds. Give password, token and record content redaction explicit checks.

Phase 3 establishes actual endpoint and event compatibility.
