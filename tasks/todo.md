# Luminara agent browser implementation checklist

Use the matching task IDs in [the implementation plan](plan.md) for dependencies, code areas and acceptance tests.

- [ ] 1. Reproduce the real-client baseline and save the paired benchmark inputs and results.
- [ ] 2. Verify the six-operation contract and failure outcomes over HTTP.
- [ ] 3. Verify session ownership, lease expiry and human takeover with two clients.
- [ ] Checkpoint — reproduce one successful and one interrupted job on the portable host.
- [ ] 4. Verify the same explicitly shared tab through both launchers.
- [ ] 5. Validate extracted rows against supported field types and source evidence.
- [ ] 6. Replay a recipe on fresh data and detect layout drift.
- [ ] Checkpoint — compare cold and warm correctness on fresh values.
- [ ] 7. Repair one failed extraction with Pi and return a verified sample within budget.
- [ ] 8. Resume an interrupted batch with complete per-URL outcomes and no duplicates.
- [ ] Checkpoint — run the full external-agent workflow, including cancellation.
- [ ] 9. Profile and measure each throughput improvement against the frozen baseline.
- [ ] 10. Run held-out trials through both desktop launch paths, exercise fallback and publish the measured result.
