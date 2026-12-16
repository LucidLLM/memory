# Development log

## Dashboard search receipts

The optional assistant now carries the Memory service request ID with the ordered results of one lexical search. The [operator walkthrough](docs/demo.md#check-an-assistant-search-receipt) checks the exact revision array under separate database authority. The dashboard remains read-only for this workflow. The standalone MCP tool, LangGraph example and HTTP v1 contracts keep their existing public shapes.

The graph fixture covers service ID validation and ordinary result compatibility. Demo tests cover concurrent searches, empty and incomplete results, failed retries and session changes.
