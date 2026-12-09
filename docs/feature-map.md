# Luminara Browser Feature Map & Verify Recipe

## Feature Map

### 1. Luminara v4 Native Desktop Shell (`luminara-shell/`)
- **Startup Loading Screen** (`src/renderer/components/SplashScreen.tsx`, `src/renderer/styles/logo.css`): Full-viewport Warm Atelier overlay (`#FAF9F6` light / `#141519` dark) with `112px` animated `LuminaraLogo`, phased readiness status, progress sweep, `Enter workspace` / `Escape` dismissal, and `prefers-reduced-motion` support. Reachable on launch (`Launch-Luminara-v4.cmd` or `electron .`) and replayable by clicking the Home hero emblem.
- **Interactive Animated Brand Logo** (`src/renderer/components/LuminaraLogo.tsx`, `src/renderer/assets/luminara-logo.png`, `luminara-icon-256.png`): Supports `mark` (`22-30px`), `hero` (`56px`), and `splash` (`112px`) variants with CSS-variable 3D pointer tilt (`--tilt-x`, `--tilt-y`), specular sheen (`--sheen-x`, `--sheen-y`), rotating SVG precision orbit ring, `620ms` click refraction ripple (`.is-pulsing`), and co-presence `--bot-tint` ring.
  - **SpaceRail Header** (`src/renderer/components/SpaceRail.tsx`): Clickable `24px` brand mark jumps to `Home` (and expands collapsed rail).
  - **Calm Home Hero** (`src/renderer/components/StageViews.tsx`): `56px` interactive emblem replays the startup loading screen on click.
  - **Setup & Preferences Modal** (`src/renderer/components/OnboardingModal.tsx`): `30px` interactive emblem in header.
  - **Native Window & Favicon** (`src/main/index.ts`, `src/renderer/index.html`): `BaseWindow` taskbar/Alt+Tab icon and HTML `<link rel="icon">` pointing to `luminara-icon-256.png`.
- **3-Zone Spatial OS** (`src/renderer/App.tsx`): Collapsible Space & Bot Rail (`Spaces`, `Tabs` with hibernate/split/close, `Team`), native Chromium `WebContentsView` stage + omnibox + Privacy Shield (`TopBar.tsx`), and Right Team Drawer (`TeamDrawer.tsx`) with `Pi`, `Remy`, `Dana`, `Research Team`, `Reva`, `Quill`, `Kit`, `Pip`.
- **Cross-Tab & Governance Views** (`src/renderer/components/StageViews.tsx`, `InboxRoutinesViews.tsx`, `CommandPalette.tsx`): `Inbox` (Mutation Firewall approval cards), `Routines & Skills` (24h schedules & Teach Recorder), `Live Lens` (cross-tab extraction table + CSV/Markdown export), and `Ctrl+K` Command Palette.

### 2. Portable Ungoogled-Chromium Host (`chromium-forge/`)
- **3D WebGL Emblem & Startup Splash** (`chromium-forge/forge/luminara_logo3d.py`): Self-contained RGBA-alpha volumetric 3D relief shader for MV3 New Tab (`luminara_pages/newtab.html`) and Desktop Splash (`#luminaraSplash`, `#splashLogoCanvas`, `#heroLogoCanvas`), plus synced `16/48/128` PNG, `512` PNG/WebP, and multi-res `luminara.ico` (`16, 24, 32, 48, 64, 128, 256`).
- **Native Win32 Supervisor & Daemon** (`desktop/`, `chromium-forge/forge/`): `LuminaraBrowser.exe`, Agent Daemon (`127.0.0.1:8796`), Forge Studio (`127.0.0.1:8795`).

### 3. Cloudflare Edge Portal (`cloudflare/`)
- **Live URL**: `https://luminara-browser.sparkling-fog-be2d.workers.dev` (`cloudflare/public/index.html`, `cloudflare/public/app.js`, `cloudflare/src/worker.js`).
- **Portal Loading Screen (`#portalSplash`)**: Animated `/luminara-logo.webp` with pointer tilt, click pulse, orbital ring, `Enter workspace`, and `Replay Intro` (`#btnPortalReplaySplash`) once per session (`sessionStorage`).
- **Interactive 3D Emblem (`#portalLogoCanvas`)**: Drag-to-orbit, click-to-pulse (`#btnPortalPulse`), `360° Spin` (`#btnPortalSpin`), plus interactive token calculator and release CTA.
- **Discovery & Health Endpoints**: `GET /api/health`, `GET /llms.txt`, `GET /.well-known/agent.json`, `GET /api/mcp-spec`.

---

## Verify Recipe

1. **Automated Desktop Shell & Asset Hygiene**:
   - Run `cd luminara-shell && npm run typecheck && npm run build && npm run smoke`
   - Expect: 0 TypeScript errors, PNG/logo assets emitted in `dist/renderer/assets/`, 0 `.innerHTML`, every source file `< 450` lines, and `SMOKE_OK` with `consoleErrors: []`.
2. **Real Electron Visual & Interactive Check**:
   - Launch `luminara-shell/node_modules/electron/dist/electron.exe luminara-shell --remote-debugging-port=9244 --user-data-dir=<temp>`
   - Verify `.lum-splash` renders with `/luminara-logo.png` (`naturalWidth: 512`), click `.lum-splash .lum-logo` (confirms `.is-pulsing`), click `Enter workspace` (`.lum-splash-hint`), verify `.lum-logo--hero` (`56px`) and `.rail-brand-left .lum-logo` (`24px`), dispatch `pointermove` (confirms non-zero `--tilt-x`/`--tilt-y`), click `.lum-logo--hero` (confirms `.lum-splash` replays), and verify 0 console errors.
3. **Python Forge & Security Suite**:
   - Run `cd chromium-forge && python -W error -m unittest discover -s tests -v`
   - Expect: All 92 tests pass (`OK`).
4. **Live Cloudflare Production & API Check**:
   - Open `https://luminara-browser.sparkling-fog-be2d.workers.dev/` in a real browser: verify `#portalSplash` renders, click `#portalSplashLogo` (`.is-pulsing`), click `#btnPortalSplashEnter`, click `#btnPortalPulse`, `#btnPortalSpin`, `#btnPortalReplaySplash`, verify `#portalLogoCanvas` and header `/icon48.png`, 0 console errors, 0 failed network requests.
   - API check: `GET /api/health` -> `200` JSON (`status: "ok"`, `version: "4.0.0"`); `GET /api/nonexistent-proof-check` -> `404`.
