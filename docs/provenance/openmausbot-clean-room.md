# Clean-room provenance: team layer Phase 1

Builder role: integration desk cloud agent.
Date: 21 Dec 2026.
Branch: `cursor/openmausbot-phase1-team-layer-a3b3`.

## Sources read

- `/cursor/stores/bot/specs/openmausbot-blueprint.md` (clean-room spec, 21 Dec 2026)
- `/cursor/stores/bot/contracts/approval-receipt.v1.json`
- Existing files in `LuminaraDigital/Luminara-Browser` on `main`, especially `gateway/` and `docs/contracts/approval-receipt.v1.json`

## Sources not opened

- OpenMausBot clone opened: no
- No research clone, screenshot, or source tree from OpenMausBot was opened, copied, or searched

## Items written for this change

| Item | Author role | Sources read | OpenMausBot clone opened | Date and notes |
| --- | --- | --- | --- | --- |
| `contracts/provenance-envelope.v1.json` | builder | Blueprint sections 3.1, 3.4, and 4; existing `X-Luminara-Signature` scheme in this repo | no | 21 Dec 2026. Original schema. HMAC over canonical JSON. |
| `contracts/handoff-assignment.v1.json` | builder | Blueprint sections 3.1, 3.3, and 4; existing receipt signature scheme | no | 21 Dec 2026. Original assignment, event, and receipt shapes. |
| `gateway/src/provenance.js`, `gateway/src/handoff.js`, `gateway/src/team_layer.js` | builder | Same blueprint and this repo's gateway modules | no | 21 Dec 2026. Staging and test only, behind `LUMINARA_TEAM_LAYER_V1`. |
| Tests under `gateway/tests/team_layer_phase1.test.mjs` | builder | Blueprint acceptance lines named in the Phase 1 request | no | 21 Dec 2026. Fake providers only. No network. |

The builder confirms the OpenMausBot clone was not opened.
