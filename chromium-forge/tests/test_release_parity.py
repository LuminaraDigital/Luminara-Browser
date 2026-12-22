"""Cross-stack release version parity and disallowed-dash regression checks."""

from __future__ import annotations

import json
import re
import tempfile
import tomllib
import unittest
from pathlib import Path

import forge
from forge.mcp_specs import APP_VERSION

REPO_ROOT = Path(__file__).resolve().parents[2]
DISALLOWED_DASHES = ("\u2013", "\u2014", "\u2015")
RELEASE_DASH_FILES = (
    "cloudflare/public/index.html",
    "cloudflare/public/app.js",
    "desktop/luminara.manifest",
    "CHANGELOG.md",
    "docs/feature-map.md",
    f"docs/RELEASE_NOTES_v{APP_VERSION}.md",
    "chromium-forge/forge/luminara_copilot_ext.py",
    "chromium-forge/forge/luminara_shield_ext.py",
    "chromium-forge/forge/portable.py",
)


def _read_toml(path: Path) -> dict:
    return tomllib.loads(path.read_text(encoding="utf-8"))


def check_release_version_parity(repo_root: Path, expected_version: str) -> list[str]:
    """Return human-readable drift messages if any release surface differs from expected_version."""
    errors: list[str] = []

    def expect(rel: str, actual: str | None, expected: str = expected_version) -> None:
        if actual != expected:
            errors.append(f"{rel}: expected {expected!r}, got {actual!r}")

    pyproj = _read_toml(repo_root / "pyproject.toml")
    expect("pyproject.toml [project].version", pyproj.get("project", {}).get("version"))

    for wr in ("wrangler.toml", "wrangler.staging.toml"):
        cfg = _read_toml(repo_root / wr)
        expect(f"{wr} [vars].APP_VERSION", cfg.get("vars", {}).get("APP_VERSION"))

    pkg = json.loads((repo_root / "luminara-shell/package.json").read_text(encoding="utf-8"))
    expect("luminara-shell/package.json version", pkg.get("version"))

    lock = json.loads((repo_root / "luminara-shell/package-lock.json").read_text(encoding="utf-8"))
    expect("luminara-shell/package-lock.json version", lock.get("version"))
    expect("luminara-shell/package-lock.json packages[''].version", lock.get("packages", {}).get("", {}).get("version"))

    cargo = _read_toml(repo_root / "desktop/Cargo.toml")
    expect("desktop/Cargo.toml [package].version", cargo.get("package", {}).get("version"))

    manifest_txt = (repo_root / "desktop/luminara.manifest").read_text(encoding="utf-8")
    m_ver = re.search(r'<assemblyIdentity\b[^>]*\bversion="([0-9]+(?:\.[0-9]+)+)"', manifest_txt)
    expect("desktop/luminara.manifest version", m_ver.group(1) if m_ver else None, f"{expected_version}.0")

    html = (repo_root / "cloudflare/public/index.html").read_text(encoding="utf-8")
    for required in (f"Luminara Browser v{expected_version}", f"LUMINARA BROWSER v{expected_version}"):
        if required not in html:
            errors.append(f"cloudflare/public/index.html: missing {required!r}")
    for stale in ("v5.1.0", "v4.0.0"):
        if stale in html:
            errors.append(f"cloudflare/public/index.html: contains stale version {stale!r}")

    ext_expectations = (
        ("chromium-forge/forge/luminara_copilot_ext.py", 1),
        ("chromium-forge/forge/luminara_shield_ext.py", 1),
        ("chromium-forge/forge/portable.py", 2),
    )
    needle = f'"version": "{expected_version}"'
    for rel, min_count in ext_expectations:
        count = (repo_root / rel).read_text(encoding="utf-8").count(needle)
        if count < min_count:
            errors.append(f"{rel}: expected at least {min_count} occurrences of {needle!r}, got {count}")

    return errors


def check_no_disallowed_dashes(repo_root: Path, rel_paths: tuple[str, ...]) -> list[str]:
    """Return error strings for any file containing en, em, or horizontal-bar dashes."""
    errors: list[str] = []
    for rel in rel_paths:
        text = (repo_root / rel).read_text(encoding="utf-8")
        for line_no, line in enumerate(text.splitlines(), 1):
            for ch in DISALLOWED_DASHES:
                if ch in line:
                    errors.append(f"{rel}:{line_no}: disallowed Unicode dash U+{ord(ch):04X}")
    return errors


def _write_fixture_tree(root: Path, version: str, staging_version: str | None = None) -> None:
    def put(rel: str, content: str) -> None:
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")

    put("pyproject.toml", f'[project]\nversion = "{version}"\n')
    put("wrangler.toml", f'[vars]\nAPP_VERSION = "{version}"\n')
    put("wrangler.staging.toml", f'[vars]\nAPP_VERSION = "{staging_version or version}"\n')
    put("luminara-shell/package.json", json.dumps({"version": version}))
    put("luminara-shell/package-lock.json", json.dumps({"version": version, "packages": {"": {"version": version}}}))
    put("desktop/Cargo.toml", f'[package]\nversion = "{version}"\n')
    put("desktop/luminara.manifest", f'<assemblyIdentity version="{version}.0" />')
    put("cloudflare/public/index.html", f"<title>Luminara Browser v{version}</title><span>LUMINARA BROWSER v{version}</span>")
    put("chromium-forge/forge/luminara_copilot_ext.py", f'{{"version": "{version}"}}\n')
    put("chromium-forge/forge/luminara_shield_ext.py", f'{{"version": "{version}"}}\n')
    put("chromium-forge/forge/portable.py", f'{{"version": "{version}"}}\n{{"version": "{version}"}}\n')


class TestReleaseParity(unittest.TestCase):
    def test_repo_release_version_parity(self) -> None:
        self.assertEqual(forge.__version__, APP_VERSION, "forge.__version__ drifted from APP_VERSION")
        self.assertEqual(check_release_version_parity(REPO_ROOT, APP_VERSION), [])

    def test_repo_release_surfaces_have_no_disallowed_dashes(self) -> None:
        self.assertEqual(check_no_disallowed_dashes(REPO_ROOT, RELEASE_DASH_FILES), [])

    def test_helpers_fail_clearly_on_version_drift_and_unicode_dash(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture_tree(root, "5.3.0", staging_version="5.2.9")
            drift = check_release_version_parity(root, "5.3.0")
            self.assertEqual(len(drift), 1)
            self.assertIn("wrangler.staging.toml", drift[0])
            self.assertIn("5.3.0", drift[0])
            self.assertIn("5.2.9", drift[0])

            bad_file = root / "CHANGELOG.md"
            bad_file.write_text("Title \u2014 bad dash\n", encoding="utf-8")
            dash_errs = check_no_disallowed_dashes(root, ("CHANGELOG.md",))
            self.assertEqual(len(dash_errs), 1)
            self.assertIn("CHANGELOG.md:1", dash_errs[0])
            self.assertIn("U+2014", dash_errs[0])


if __name__ == "__main__":
    unittest.main()
