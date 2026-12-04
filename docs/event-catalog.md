# Event catalog status

The first milestone has no public event stream. This table lists proposed event families to review before freezing their contracts.

| Proposed family | Intended meaning | Key invariant |
| --- | --- | --- |
| `memory.created` | A new explicit or policy-approved memory was committed | Replayed receipt emits no second event |
| `memory.updated` | A scoped memory changed | The event identifies the accepted revision once history exists |
| `memory.deleted` | The scoped item was withdrawn | No memory text or metadata in the event |
| `consolidation.proposed` | A worker recorded an inspectable proposal | The proposal is separate from application of the change |
| `consolidation.applied` and `consolidation.reversed` | An authorized operation applied or compensated for a committed change | Replay and recovery preserve lineage |

Generate the published catalog with JSON schemas from source-owned runtime validators as event families ship. Source labels, version fields, identifiers and delivery order receive explicit compatibility treatment. See [events and webhooks](events-and-webhooks.md) and [schema generation](schemas/README.md).
