# Luminara Machine: production implementation plan

Written 16 December 2026. Horizon: 2036. Companion to [vm-sandbox-review.md](vm-sandbox-review.md), which holds the repository findings and licences.

## Outcome

A person holding a file they do not trust can open it in a sealed, disposable machine without leaving Luminara, and can prove afterwards that nothing stayed behind. Later, an agent can do work in that machine while the person watches.

**The rule that does not change:** the machine protects the user. It is never a way to read a page that refused us. Robots rules, 401/403/451, sign-in walls and human checks go to the user, as `forge/fallback_lanes.py` already routes them.

## Where it stands

**Not production ready, but real.** On 16 December 2026 it booted Alpine Linux 3.25.1 and a full Debian 13.8 LXDE desktop on QEMU 11.1.0 with hardware acceleration, on one Windows 11 PC. Linux (KVM) and macOS (HVF) hosts and Windows guests are untested. Screenshots: [Alpine](vm-design/real-linux.png), [Debian desktop](vm-design/debian-desktop.png).

Repeat the real-engine checks with `npm run test:machine:real -- <image.iso> 100`.

| Built now | Evidence |
|---|---|
| Machine view, in the rail and command palette | Real Electron smoke run; screenshots in light, dark, narrow, low-time and no-engine states |
| Start, time limit, add time, close, receipt | 21 tests with a scripted engine, plus 100 start and close cycles on real QEMU with nothing left behind. Most cycles closed before the guest finished booting |
| No network card, no shared folder, no listening port | Argument test; inside real Linux only loopback exists, and the host gateway and internet are unreachable |
| Engine inherits no keys or tokens | Test |
| System image opened read-only; changes go to a throwaway layer | Real guest overwrote 64 MB of its own disk; the image hash was identical afterwards |
| A crash of Luminara kills the engine and deletes the run | Force-killed Luminara, the guard and the engine in turn on real QEMU; nothing survived |
| One Space cannot see or drive another Space's machine | Test |
| Risky downloads are listed in the Machine view, never opened | A real download was listed, sent in with a matching checksum, and run inside the guest; writes to its disk were refused. The Save dialog was bypassed in this test |

Known limits:

- Clean-up after a crash relies on the guard and the engine noticing a closed pipe. A hung engine might not. A Job Object in phase 1 covers that case.
- If the guard is killed together with Luminara, files stay until the next launch removes them.
- "Deleted" is an ordinary delete, not secure erasure.
- "System image: unchanged" compares size and modified time, not a full hash.
- The 8 GB write limit is checked once a second, so a fast writer can overshoot it.
- The screen is a sequence of whole pictures: right for installers and documents, wrong for video. There is no sound.
- On Linux and macOS hosts, screen pictures still pass through a file in the run folder (size-capped at 64 MB, deleted on close). On Windows each picture crosses its own private pipe and never reaches the disk. The pipe has no access list of its own, so another program running as the same Windows user could connect first and show a fake picture. It cannot read the guest or send it input.

Measured with the Debian desktop at 1280 x 800:

| Check | Result |
|---|---|
| Dragging a window | 23 pictures a second (4.5 before the change below) |
| Scrolling a document in LibreOffice | 24.5 pictures a second |
| Right-click until the first changed picture | about 60 ms |
| Pointer position | Exact to the pixel at the two points checked |
| Memory with Firefox, LibreOffice and a terminal open | 788 MB of 2 GB still available |
| Opening a downloaded archive and its document by double-click | Worked |

The desktop showed the PNG route was too slow: 53 ms a picture plus a fixed wait. Raw pictures over a private pipe take 5.5 ms on the real engine (p95 7.8 ms over 200 pictures), and the view now refreshes quickly while something changes and slows down when idle. The drive holding the file was also renamed from "QEMU VVFAT" to "YOUR FILE".

An independent review of that change found six problems. Each now has a test that fails without the fix:

- A picture that never arrived froze the view. Pictures now fail after 5 seconds and the view shows it.
- A late picture could be paired with the next request. Each picture now has its own pipe.
- Closing did not cancel a picture in flight. It does now.
- There was no size cap off Windows. The cap is now 64 MB everywhere.
- A slow engine could queue pointer moves without limit. Move-only input is dropped after four waiting commands; keys and clicks are never dropped.
- A small picture could carry unrelated memory to the window. Pictures are copied.

The pipe access list is still open; see the limits above.

The first real boot found two faults the scripted engine had hidden, both fixed:

- QEMU on Windows loses input when commands overlap, after which the machine stops listening. Commands now wait their turn: 8,000 in a row ran without an error, where overlapping ones failed within 13. The scripted engine now fails the same way, so the tests catch it.
- The USB keyboard lost letters during fast typing. Machines now use the built-in PS/2 keyboard, which was exact at every speed tested.

## What each source contributed

| Source | Idea taken | What Luminara does differently |
|---|---|---|
| dockur/windows | Staged start, graceful stop, viewer in a web page | No container, web viewer or port. Control and display travel over the engine's own pipes |
| dockur/macos, Docker-OSX | Throwaway boot layer | No macOS guest on Windows or Linux; Apple's licence limits it to Apple hardware |
| UTM | Disposable start, versioned profile, isolation switch, separate helper | Disposable is the only mode, and it ends with a receipt |
| WebVM | Read-only base plus overlay, visible agent steps | Keys stay in the main process, never in the page |
| Puter | Deliberate consent, replaceable providers | No second desktop; tabs and Spaces already do that job |
| HiddenVM | Forget by default | Applies to one machine run. Hiding activity is out of scope |
| 21st.dev tool-call indicator | Work shown as readable steps | Becomes the "What happened" log, which is saved in the receipt |
| 21st.dev desktop, MacBook, orb | The need for a frame and a live state | The chamber is the frame and the seal is the live state |

No code, assets or images were copied.

## Design: the glovebox

A laboratory glovebox lets you handle something dangerous without it touching you.

- **The seal** is the line around the chamber. Dashed while open, unbroken once sealed, then it shortens with the time left and turns amber in the last five minutes. It is the only status light.
- **Two ports** take what goes in: a system and, optionally, a file.
- **The receipt** replaces the screen on close: file, duration, network, working files, system image.
- **What happened** lists each step in plain words.

Screenshots from the real app, with the scripted engine supplying the guest picture: [open](vm-design/open.png), [sealed](vm-design/sealed.png), [low time, dark](vm-design/low-time-dark.png), [receipt](vm-design/receipt.png).

Tokens are in [design.md](design.md). Later phases add to this chamber, not new screens: network becomes a third port, and an agent's presence becomes a name beside the time left.

## Ideas for the next phases, ranked

Ranked by value to the user against cost and risk. These are judgements, not measurements.

| # | Idea | What the user gains | Phase |
|---|---|---|---|
| 1 | One-click starter image, pinned and checksummed | No hunting for an ISO | 2 |
| 2 | "Open in a machine" on the download itself | The safe path is the short path | 2 |
| 3 | Take a file out, with scan and approval | Useful work can leave; nothing leaves silently | 3 |
| 4 | Before-and-after report: what an installer added or changed | Evidence for trusting a file, not a guess | 3 |
| 5 | Network through a named-sites port | Installers that need one site get only that site | 4 |
| 6 | A bot works inside while you watch, and you can take over | Agents can use desktop software safely | 5 |
| 7 | Replay a run from its receipt | Support and audit teams can reproduce a result | 5 |
| 8 | Team policy: allowed images, time limits, network off | Organisations can permit it at all | 6 |
| 9 | Other engines: Hyper-V, Apple Virtualization on Macs | Survives any one engine disappearing | 6 |

Rejected: stealth browsing from the machine, macOS guests off Apple hardware, a desktop inside the browser, machines that persist by default, sharing the clipboard by default.

## Phases

Each phase ships alone, behind its exit gate. There are no dates, because the first real boot will change the estimates.

### Phase 1: prove it on a real engine

1. Boot a pinned live Linux ISO with QEMU 11.1. Windows (WHPX) is done; Linux (KVM) and macOS (HVF) remain.
2. Done on Windows: keyboard, screen, read-only file copy, mouse, scrolling, and runs ended by the user, the time limit and the guest. Remaining: the storage limit.
3. Put the guard and engine in a Windows Job Object with kill-on-close. `desktop/src/supervisor.rs` already does this for the daemon; reuse it. On Linux use `PR_SET_PDEATHSIG`; on macOS watch the parent with `kqueue`.
4. Done on Windows: the guest has no network card and reaches neither the host nor the internet.
5. Add a nightly job that boots the real engine in CI.

**Exit gate:** 100 consecutive start and close cycles per platform with no leftover process or folder; killing Luminara, the guard or the engine at random leaves nothing running; the guest reaches no address.

### Phase 2: make it usable in one minute

1. Starter image: a small Linux desktop built from a published recipe, with a SHA-256 and signature checked before first use. Download only on an explicit click showing its size.
2. Guided engine setup, with the version checked and a minimum set.
3. An "Open in a machine" action on risky downloads, and the `isolated_sandbox` lane shown in bulk results with its one action.
4. Free disk and memory checks before starting, with a clear message.
5. Accessibility pass: keyboard-only use, screen-reader announcements for phase changes, high contrast, 200% zoom.

**Exit gate:** at least 8 of 10 first-time testers open a supplied file in a machine within one minute once the engine and image are installed, with no help; no critical accessibility failures.

### Phase 3: let results out safely

1. An outbox disk, read by Luminara only after the machine stops. Parse it in a sandboxed helper, because a hostile guest controls that filesystem.
2. Each file needs approval showing its name, type and size, and gets a mark-of-the-web tag on Windows.
3. Before-and-after report comparing the throwaway layer with the base image.
4. Replace the folder-backed file port with a generated read-only image, which removes a fragile engine feature.
5. Hash the system image when it is chosen and before each start.

**Exit gate:** fuzzing the outbox parser for 24 hours finds no crash outside the helper; no file leaves without an approval record.

### Phase 4: a network port, off by default

1. Use the engine's restricted user network with one forward to a Luminara proxy. Plain user networking is not acceptable: by default a guest can reach services on the host.
2. Allow named sites for one run. Block loopback, private and link-local ranges after name resolution, and recheck on every connection.
3. List contacted sites in the receipt. No Space cookies, proxy credentials or VPN routes are passed in.
4. The proxy identifies itself honestly and obeys the same refusal rules as Forge.

**Exit gate:** an external tester cannot reach the host or local network; DNS rebinding and IPv6 cases are in the test suite.

### Phase 5: a bot at the gloves

1. Four tools only: look, click, type, wait. The same input path the user has, with no shell into the guest.
2. Every step appears in "What happened". The user takes over by touching the screen, and the bot stops at once.
3. Screen text is untrusted input. It cannot grant permissions, and a bot that has read it cannot act outside the machine without a new approval.
4. Step, time and spend limits per run, and an evaluation set of 30 desktop tasks run on every model change.

**Exit gate:** at least 80% success on the 30 tasks; zero actions outside the machine across a prompt-injection suite.

### Phase 6: organisations and other engines

1. A signed policy file for images, limits, network and export.
2. A second engine behind the existing `Engine` interface, to prove the interface holds.
3. Receipts signed with a device key and exportable in bulk.
4. A faster display (H.264 or shared memory) only if 23 pictures a second blocks real tasks.

**Exit gate:** the same lifecycle suite passes unchanged on both engines.

## Production readiness

| Area | Requirement before general release |
|---|---|
| Security | External review of the guard, argument builder, proxy and outbox; a published threat model; engine security updates shipped within 7 days of a critical advisory |
| Licensing | Today the user installs QEMU (GPL-2.0) and Luminara starts it as a separate program. If Luminara bundles it, ship the licence text and matching source, and get legal review first |
| Windows guests | The user supplies their own licence and image. Luminara does not download Windows |
| Packaging | The shell has no installer config yet. Signed builds must keep Electron's RunAsNode fuse on for the guard, or replace the guard with the Rust supervisor. Prefer the supervisor, then turn the fuse off |
| Reliability | 99.5% of starts succeed on supported hardware; no leftovers after any exit |
| Performance | Window responsive throughout; chamber ready for input within 10 seconds of the engine starting, excluding guest boot |
| Privacy | No telemetry about files or images. Optional counts only: starts, end reasons, errors |
| Support | Save a diagnostic bundle on request, with file names removed by default |
| Rollout | Off by default, then opt-in preview, then default on. One setting removes the view and deletes its data |
| Rollback | The feature owns one folder and one profile file. Removing it touches no tab, Space or bot |

Targets above are proposals to be checked against Phase 1 measurements.

## Permissions, retention and deletion

- Each run needs a user's click. An agent can suggest a machine, never open one, until Phase 5 adds its own approval.
- Kept: `machine/profile.json` (image path and limits). Kept in memory until Luminara closes: steps and the last receipt.
- Deleted on close: the file copy, screen captures and every guest write.
- Saved only if asked: the receipt, as plain JSON.

## Ten-year test

- **Chromium or Electron changes:** the manager is plain Node and the view draws one canvas. Either can be replaced separately.
- **QEMU disappears:** only `qemu.ts` knows about it. The profile names a backend, so another can read the same file.
- **A model provider disappears:** nothing here uses one before Phase 5, and those four tools are model-neutral.
- **A site is redesigned:** the machine never depends on a site's layout.
- **The user leaves:** images stay in standard formats, and receipts and profiles are readable JSON.
- **Offline:** everything through Phase 3 works with no network once the engine and image are installed.

## Expand or retire

Review after 90 days of opt-in preview, using optional counts.

- **Expand to Phase 4** if at least 10% of preview users start a machine twice in a month, and at least 15% of machines end early because the guest needed a network.
- **Hold** if starts fail more than 2% of the time. Fix reliability before adding anything.
- **Retire** if fewer than 2% of preview users start a second machine. Keep the fallback lanes, which do not depend on it.
