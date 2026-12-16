# Disposable sandboxes for pages Luminara should not read directly

Reviewed 16 December 2026 with a horizon through 2036. Repeat annually and whenever the engine, a VM backend, the bulk outcome format or a licence below changes.

## The decision first

The request was an in-house VM that the agent uses automatically "when something can't be scraped or should not be scraped". We split that in two, because the two cases need opposite answers:

- **Should not be read** (robots.txt disallow or unreadable, HTTP 403/451, a login wall, a human-verification challenge). A VM changes the fingerprint, not the permission. Using one here would be detection evasion and would break the rule Forge already states in `extractor.py`: gates are reported for human handoff, never bypassed. Luminara stops and tells the user what they can do themselves.
- **Unsafe to open on the host** (installers, disk images, archives, unknown binaries), and later **tasks that need another OS** (a Windows-only tool, a Linux CLI, Safari on Apple hardware). This is where a disposable VM earns its place: it protects the user, not the scraper.

So the VM is an isolation lane the user approves, not an automatic scraping fallback.

## What shipped in this pass

`chromium-forge/forge/fallback_lanes.py` gives every unfinished bulk or fetch outcome exactly one `next_lane` (schema `luminara.fallback-lane/v1`):

| Lane | Trigger | Who acts | Automatic |
|---|---|---|---|
| `respect_refusal` | robots disallow/forbidden/unavailable, HTTP 403/451 | the user, in their own tab, if entitled | no |
| `human_handoff` | detected gate, HTTP 401/407 | the user signs in or completes the check | no |
| `retry_later` | HTTP 429/503, robots crawl delay | Luminara, after the existing throttle delay | only when `retryable` |
| `isolated_sandbox` | URL path ends in an executable, installer, disk-image or archive suffix | the user approves a disposable sandbox | no |
| `rendered_read` | static reader reported `handoff` (page needs scripts) | the user shares a rendered tab read-only | no |
| `report` | anything else | the user reviews the error | no |

Refusals are checked before the file-type rule, so `setup.exe` behind a 403 is still a refusal. `BulkEngine.run_job` attaches `next_lane` to each unfinished item, so it also lands in the checkpoint JSON. Nothing else changed: no new requests, permissions, storage or processes.

## What we learned from each repository

Every repository was read at a pinned commit. Nothing was executed. No code, assets or images were copied.

| Repository | Commit | Licence | What it is | Verdict |
|---|---|---|---|---|
| [dockur/windows](https://github.com/dockur/windows/tree/013ea27498e0e820a46b3861a0fa047d5b19d846) | 013ea27 | MIT | QEMU/KVM in Docker; ordered stage scripts sourced by `src/entry.sh`; noVNC on 8006, RDP 3389; ACPI graceful stop in `src/power.sh` | Borrow the staged entry, web viewer port and graceful stop. Do not borrow `src/mido.sh`, which scrapes Microsoft's download API through its anti-bot fingerprint flow and breaks whenever that changes. Users need their own Windows licence. |
| [dockur/macos](https://github.com/dockur/macos/tree/16a5b470cdd601bae8b05b02d748d7edfb36c12e) | 16a5b47 | MIT | Same base; fetches recovery images from Apple's undocumented endpoint, builds OpenCore | Its own README notes Apple's EULA allows macOS guests only on Apple hardware. Luminara must not offer a macOS guest on Windows or Linux hosts. |
| [sickcodes/Docker-OSX](https://github.com/sickcodes/Docker-OSX/tree/aa05a2c9a06aabfc8542c1c373ad1ad0af74ede3) | aa05a2c | GPL-3.0 | Arch image with QEMU, `snapshot=on` boot disk, SSH/X11/VNC viewers | Same EULA limit. Its Dockerfile disables pacman signature checks and ships fixed default serials. Idea only: copy-on-write boot disk. |
| [utmapp/UTM](https://github.com/utmapp/UTM/tree/3d4b8d8cb1ce93a8b1a9610695c12487685f0c15) | 3d4b8d8 | Apache-2.0 | QEMU-as-library plus Apple Virtualization.framework behind one `UTMVirtualMachine` protocol; `.utm` bundle = `config.plist` + `Data/` | The best design reference. See the patterns below. |
| [leaningtech/webvm](https://github.com/leaningtech/webvm/tree/89a14459c3fc3c4c2c72d064a11a19281252e1bd) | 89a1445 | Apache-2.0 wrapper; CheerpX engine separately licensed | x86 Linux in the browser; streamed ext2 base + IndexedDB overlay; reset wipes the overlay | The README says organisational use of CheerpX needs a commercial licence. Treat CheerpX as a paid, replaceable backend. The wrapper's COOP/COEP service worker and agent tool adapter are reusable under Apache-2.0. |
| [HeyPuter/puter](https://github.com/HeyPuter/puter/tree/78f0136b7abfbcb3018915c2993169a5c3c8b429) | 78f0136 | AGPL-3.0 (except `src/puter-js`, Apache-2.0) | Web desktop: iframe apps, `postMessage` IPC, permission dialogs, 26 AI providers behind one interface | Reference only. Shipping its GUI or backend inside Electron would place Luminara under AGPL. |
| [aforensics/HiddenVM](https://github.com/aforensics/HiddenVM/tree/4f7e932098d6284b55b1785b167433405af05abd) | 4f7e932 (July 2024) | GPL-3.0 | VirtualBox on the amnesic Tails OS, with VMs kept in a user-chosen encrypted container | Only the principle is relevant: amnesic by default, durable state only where the user explicitly puts it. Its anti-forensic aims are out of scope. Lightly maintained; Tails updates break it. |

### Patterns worth carrying forward

1. **Disposable is a start option, not a profile.** UTM's "run without saving changes" maps to QEMU `-snapshot` or a per-run overlay directory deleted at stop, and it hard-refuses suspend, snapshots and screenshot persistence while set (`Services/UTMVirtualMachine.swift`, `UTMQemuConfiguration+Arguments.swift`). WebVM does the same with an overlay over a read-only base. Luminara's sandbox should default to this, with nothing written outside a per-run folder.
2. **Versioned config with a stub read.** UTM decodes only `Backend` and `ConfigurationVersion` first, rejects too-old and too-new versions with distinct errors, and keeps runtime-only fields out of the saved keys. A future `luminara.sandbox/v1` profile should copy that shape so a backend can be swapped without touching user data.
3. **Host capabilities outside the portable config.** UTM keeps shared-folder bookmarks in a per-host registry, enforces read-only at the bookmark, and runs QEMU in a separately sandboxed helper. Luminara's equivalent: share nothing by default; a share is a one-run, read-only grant held in the main process.
4. **One web viewer, user-mode networking.** dockur's noVNC on one port lets a VM appear as an ordinary tab. User-mode networking (`-netdev user` or passt) needs no admin rights or tun device, but by default it lets a guest reach host services.
5. **Pre-baked, pinned images.** dockur installs Windows at first boot (multi-GB download, long install, fragile URLs). A checksummed golden image plus a copy-on-write overlay starts quickly and works offline.
6. **Agent tools inside the VM stay visible.** WebVM's Claude tab labels each tool call with an icon and one line, separate from API history, and stops a batch at the first failure (`src/lib/anthropic.js`). Its browser-side API key in `localStorage` is the part not to copy: keys stay in Luminara's main process.

## Ten-year stress test

- **Engine change.** The lanes read only the outcome dictionary (`status`, `http_status`, `gate_type`, `handoff`, `url`, `retryable`), not Chromium internals. A new engine needs only to produce those fields.
- **A VM backend disappears.** The lane names the need (`isolated_sandbox`), not a product. Candidate backends sit behind it: an in-memory Electron partition today, then QEMU or Hyper-V/Virtualization.framework, then a browser-side engine if licensing allows. If none is installed, the lane still reports and does nothing.
- **A site redesign.** Gate detection lives in the existing snapshot script and can miss new challenge designs. A miss becomes `report`, not an automatic retry, so a redesign cannot cause the agent to hammer or slip past a site.
- **The user leaves.** `next_lane` is plain JSON inside the existing checkpoint file, readable without Luminara. A future sandbox profile is a plain file; disk images stay standard qcow2/raw so other hypervisors open them.
- **Offline.** Routing is pure and local. A pre-baked image boots without network.

## Permissions, retention, deletion

The router adds no permission. It cannot open, download or fetch anything. The sandbox lane must: require a per-run approval; start with no shared folders, no clipboard and no host credentials; deny network by default (plain user-mode NAT is not enough, because a guest can reach host services through it); discard the overlay on close; and never receive Space cookies. Space boundaries and the mutation firewall stay unchanged. Checkpoints already redact through the ledger; `next_lane` contains no page text.

## UI references from 21st.dev

All four were read from their public pages; no code was copied.

- **Tool-call indicator** (mmrahmanbappi, MIT): staged reveal of an agent's work. Fits the lane display: show each unfinished URL with its lane and the one action the user can take. Build it in Luminara's own tokens.
- **Desktop OS** (aashirzayd, MIT): a draggable window desktop inside the page. It would duplicate tabs and Spaces. Use a VM tab with the viewer instead.
- **Voice-powered orb** (isaiahbjork, licence not stated): microphone-reactive WebGL. Not relevant to sandboxing, licence unknown, and a decorative orb conflicts with the design rules. Skip.
- **MacBook mockup** (saurabh-2607, MIT): a device frame for marketing. Framing a VM in a fake laptop adds no information. Skip in product; a marketing page may consider it.

## Evidence and next decision

Verified: `tests/test_fallback_lanes.py` covers finished reads, refusals (including a risky file behind a 403), gates, rate limits with and without `retryable`, executable and archive suffixes with a false-positive guard, script pages and unknown failures. Existing batch, bulk and robots tests still pass.

## Update, later on 16 December 2026

The user asked for the machine itself, so the three-step ladder first proposed here (bulk view, then an Electron partition, then QEMU) was skipped in favour of a QEMU-backed view. An Electron partition would isolate web sessions, not a native installer.

Built since: the Machine view, its lifecycle, a crash guard, the receipt, 21 tests against a scripted engine, and real boots of Alpine Linux and a Debian desktop on QEMU 11.1.0 with hardware acceleration on Windows. Not verified: other hosts and Windows guests. The lane display in bulk results and gate detection accuracy are also still open.

Current status, phases and expand or retire thresholds are in [vm-implementation-plan.md](vm-implementation-plan.md), which replaces the earlier next steps. Keep `respect_refusal` whatever happens to the machine: it is a policy, not a feature to measure.
