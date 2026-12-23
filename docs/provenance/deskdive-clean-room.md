# Clean-room provenance: Supervised Action Layer draft

Builder role: integration desk cloud agent.
Date: 23 Dec 2026.
Branch: `cursor/supervised-action-layer-04ef`.
Base branch: `cursor/openmausbot-phase1-team-layer-a3b3`.

## Sources read

- `/cursor/stores/bot/specs/deskdive-blueprint.md` (clean-room spec, 23 Dec 2026)
- `/cursor/stores/bot/specs/openmausbot-blueprint.md` (clean-room spec, 21 Dec 2026), for the Team Layer contracts this draft reuses
- Existing files in `LuminaraDigital/Luminara-Browser` on `cursor/openmausbot-phase1-team-layer-a3b3`, especially `gateway/`, `contracts/`, and `docs/contracts/`

## Sources not opened

- DeskDive clone opened: no
- OpenMausBot clone opened: no
- No research clone, screenshot, or source tree from DeskDive or OpenMausBot was opened, copied, or searched

## Items written for this change

| Item | Author role | Sources read | DeskDive clone opened | Date and notes |
| --- | --- | --- | --- | --- |
| `docs/gateway/supervised-action-parity.md` | builder | Blueprint sections 1, 2, 3.2, 3.6, and 4 | no | 23 Dec 2026. Parity list written before the gateway code. |
| `contracts/action-proposal.v1.json` | builder | Blueprint section 3.4 and existing HMAC scheme in this repo | no | 23 Dec 2026. Original schema. Effect class, payload hash, lease epoch. |
| `contracts/authority-lease.v1.json` | builder | Blueprint section 3.4 and `handoff-assignment.v1` | no | 23 Dec 2026. Original lease, epoch, pause, stop, and revoke shapes. |
| `contracts/action-receipt.v1.json` | builder | Blueprint section 3.4 and existing receipt signature scheme | no | 23 Dec 2026. Original before and after hashes, independent verifier, hash chain. |
| `gateway/src/supervised.js` and related gateway modules | builder | Same blueprint and this repo's Team Layer modules | no | 23 Dec 2026. Staging and test only, behind `LUMINARA_SUPERVISED_ACTION_V1`. |
| Tests under `gateway/tests/supervised_action.test.mjs` | builder | Blueprint acceptance lines for phases 1 to 3 and the 3.5 flow | no | 23 Dec 2026. Fake apps only. No network. |

The builder confirms the DeskDive clone was not opened.
