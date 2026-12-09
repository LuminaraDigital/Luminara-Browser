# Luminara agent browser implementation checklist

Use the matching task IDs in [the implementation plan](plan.md) for dependencies, code areas and acceptance tests.

- [x] 1. Reproduce the real-client baseline and save the paired benchmark inputs and results. Held-out run at `3feafa6`: 8,000/8,000 correct, warm median 1,695.78 records/minute. See `chromium-forge/outputs/catalog-baseline-frozen` and the root gate ledger.
- [x] 2. Verify the six-operation contract and failure outcomes over HTTP. See `test_agent_native_http.py` and `test_scoped_contract.py`.
- [x] 3. Verify session ownership, lease expiry and human takeover with two clients. The real portable suite also verifies foreground input and a queued action revoked before dispatch.
- [x] Checkpoint — reproduce one successful and one interrupted job on the portable host.
- [x] 4. Verify the same explicitly shared tab through both launchers. The portable supervisor test drives the bundled operator controls. The Electron smoke compares the shared marker with a second live tab at the same URL.
- [x] 5. Validate extracted rows against supported field types and source evidence.
- [x] 6. Replay a recipe on fresh data and detect layout drift.
- [x] Checkpoint — compare cold and warm correctness on fresh values.
- [x] 7. Repair one failed extraction with Pi and return a verified sample within budget.
- [x] 8. Resume an interrupted batch with complete per-URL outcomes and no duplicates.
- [x] Checkpoint — run the full external-agent workflow, including cancellation.
- [x] 9. Profile and measure each throughput improvement against the frozen baseline. The 24-page switch comparison isolated the static-table settling change. On 100 held-out pages the final release measured 2.210× cold and 2.273× warm across ten matched pairs. [Trials and profiling results](../docs/agent-throughput-results.md)
- [x] 10. Run held-out trials through both desktop launch paths, exercise fallback and publish the measured result. Both operator-issued grant paths delivered all 8,000 expected rows across 20 jobs per launcher. Warm medians were 3,805.21 correct rows/min on the portable host and 3,371.12 on Electron. The real fallback tests exercise scripted content and the static-path switch. [Release report](../docs/agent-throughput-results.md)
