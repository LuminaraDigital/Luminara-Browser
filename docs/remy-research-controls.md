# Remy research controls

In the Team drawer, select Remy → Browser & computer. Choose Browser for the active tab, Desktop for an image of one application, Windows for accessibility labels, or start a disposable Machine in this Space. Inspect locally. Select text and keep excerpts, choose a control yourself, or enter a goal and ask for one suggestion. Execute mode exposes Approve once. Stop cancels pending work. Check any step already dispatched. Refresh after a change.

Research chat and Council already compare sources. Replay repeats recorded paths and Pi operates a guest. The missing task was to follow a finding from an open tab into a desktop reference with the same review process and keep evidence without copying entire pages into chat. The panel combines exact excerpts, duplicate checks per displayed title and surface, action outcomes and optional answers. Titles can collide. Verify provenance before citing.

## Source review

Inspected shallow checkouts. Each root license was MIT at review. No upstream code was copied or run. README coverage is a claim, not a compatibility test.

* [open-computer-use Windows runtime](https://github.com/iFurySt/open-computer-use/blob/9cd68cdb86abdf65b547783f0c4255f154ea5d45/apps/OpenComputerUseWindows/runtime.ps1) checks window bounds before acting. Its README describes multi-platform MCP. Remy binds a single observation to a process start, handle, accessibility structure and bounds, or DOM identity.
* [dsh-desktop-operator Windows implementation](https://github.com/zjh02249/dsh-desktop-operator/blob/f04c3cdbc9ab47a12b1c9e7674cabe05ca67306f/runtime/windows/main.go) separates indexed observations from screenshot coordinates. Its README describes Windows Graphics Capture. Remy limits coordinates to a selected window or disposable guest. The preview marks points and drag endpoints. Windows also offers UI Automation without images.
* [Cua action records](https://github.com/trycua/cua/blob/b821a2e0b55fb5a5861f2363bf44610711c06294/libs/cua-driver/rust/crates/cua-driver-core/src/action_record.rs) distinguish confirmed, partial, unverifiable, suspected no-op and refused outcomes. Remy checks page or accessibility state, reports uncertainty and treats a changed frame as visual feedback only.

## Permission and data boundaries

* The main process validates the active Space and uses a short-lived ticket for one reviewed action or one bounded navigation run. The trusted drawer handles Plan mode. The model returns an index or a guest point. No general command interpreter is exposed. Stop cannot recall sent data or undo effects.
* Browser uses the active HTTP(S) document, up to 3,000 body characters and 80 controls. It skips detected sign-in challenges, shared or recorded tabs. Headings, scroll, disclosures and new background links are supported. Page handlers and links may have side effects. Inspect the destination. Normal tab history and mutation approvals still apply.
* Windows accessibility titles are listed locally on request. OS windows are outside Space isolation. Select only a window you can share. The fixed PowerShell adapter reads up to 65 accessibility names and 80 controls for one process. Focus, scroll, tab selection and tree expansion depend on UIA support. Password and edit filtering cannot guarantee that other labels, page text or images contain no secrets.
* Guest keys, wheel, reviewed typing and gestures use the existing Machine session. Inspecting yields control from Pi. Vision requests require loopback Ollama. A local service may have its own data policy.
* Inspect and keyword matching run locally. Ask sends the displayed observation and goal to the indicated provider. Review first. Provider retention is independent. Previews expire after two minutes. Window lists remain until replaced, stopped, switched away or unmounted. The last 30 notes and outcomes live in panel memory until cleared or unmounted. Export writes user-managed JSON (luminara.remy/v1). Delete exported files separately. No automatic model history or screenshot archive is added.

## Rolling ten-year review

Keep the shared observation and trail schema independent of Electron, UIA and guest drivers. Replace the adapter and rerun fixture contracts on an engine change. On site redesign, changed references or unsupported controls, inspect again or finish manually. If a provider disappears, choose locally, keep excerpts and export offline. Loading new network sources still needs connectivity. For migration, retain schema, timestamp, surface, title, action and result. JSON can be read independently, and Import JSON restores up to 30 validated `luminara.remy/v1` notes as inert reading records.

Recheck after driver, provider or permissions changes and annually. Compare 20 paired browser-to-document tasks with manual research. Expand only with at least 20% lower median time to a verified excerpt, no loss in citation accuracy and zero wrong-target actions. Disable affected actions on a wrong target or disclosure. Retire an adapter if it fails the gate twice after remediation. These are proposed thresholds, not measured results.

## Autonomous research

Choose Execute, Inspect locally, enter a goal and expand Autonomous research. Approve two, four, six or eight steps. Each run shares the remaining two-minute preview lease. The default is four. One-step remote text research remains available. Only loopback Ollama can receive images or run the loop. Use an installed vision model such as qwen3.5:4b in AI Setup for images.

Each observation produces one proposed action. Only scroll, show heading and opening a native HTML disclosure run automatically. Remy rechecks identity and the observation, then reads again. Expanding a page can trigger site code. Browser navigation, Stop, manual Machine input, stale state or a Space change can interrupt work. Repeated states and unverified effects pause the run. The last inference at the limit receives no action choices. A model can still misread a result. Inspect the source before citing. Returned steps are included in the panel trail. Stopping mid-run can discard the incomplete trail.

For a link, desktop point, drag, text or key, review one proposed action. Select points directly on the preview to correct a guess. To request AI typing, put the exact single-line literal in double quotes in the goal. Manual typing accepts up to 120 characters. The guest uses a US layout. Typing receipts omit the actual typed text. A saved answer or goal can still contain it.

## Desktop adapter requirements

The Desktop picker uses Electron window IDs. Inspection requests one window image. Some titles and processes are excluded, but images can include private content even with password masking. Do not choose privileged or sensitive applications. Each approved gesture checks the target and image again. An animation or caret may invalidate the preview. Native events may be ignored, partly processed, or have effects inside the app beyond the visible window. A changed frame does not establish task success. There is no fallback to global input.

* Windows uses the built-in PowerShell, Win32 client-area capture and addressed window messages. Minimized windows, protected content, custom-rendered apps and controls without a focused child can fail. Prefer Windows accessibility for structured navigation.
* Linux requires X11 with Composite, a mapped 24-bit window with a PID, Python 3.11+, Pillow and python-xlib. Events are addressed to the X window. Applications may reject synthetic events. Wayland is unsupported.
* macOS requires Screen Recording and Accessibility permissions, Python 3.11+, Pillow and pyobjc-framework-Quartz. The adapter uses screencapture and process-directed events only for a single visible normal window of the selected process. Its temporary capture is removed when the helper exits normally. A force-killed helper could leave an OS temporary file. Native execution remains unverified.
* On Unix the first available Python is selected from /opt/homebrew/bin, /usr/local/bin and /usr/bin. Install dependencies for that interpreter. Browser and guest controls do not use this desktop dependency.

## Verification

From luminara-shell run npm run typecheck, npm run lint, npm run build and npm run smoke. The Electron fixture uses a simulated model, a hidden test page with visibility overridden and a simulated guest. It opens two native disclosures under one authorization and checks the final read, excessive budgets, Stop, source replacement, Space isolation, excerpt deduplication and input validation.

Additional opt-in tests use synthetic documents and disposable windows.

* node scripts/test-remy-windows.mjs checks legacy and WPF password omission, stale rejection and tab selection.
* node scripts/test-remy-input.mjs --vision uses Electron discovery, local Qwen reading a randomized Windows button, a reviewed click, stale rejection and image readback. Both Windows tests replace the shell-process exclusion with a test PID restriction.
* node scripts/test-remy-live.mjs uses real local Qwen and three rendered screens through a simulated guest transport. It checks two model-directed scrolls and a random final value. Set REMY_TEST_DISC to the absolute path of a Debian live ISO to run a separate real QEMU boot-screen identification and disposal check. Both modes passed locally.
* python3 scripts/test-remy-x11.py checks the Linux adapter against a temporary X11 application. This passed on Ubuntu under WSL using the X11 display. The full Electron Linux build was not tested.
* python3 scripts/test-remy-macos.py checks screenshot and stale rejection against an AppKit fixture on a Mac. It requires PyObjC Cocoa. This test has not been run on macOS.

Native Mac verification, wide application compatibility, long-term savings and production rollout remain open. No unrestricted global desktop access, cloud fleet or external MCP service is enabled.
