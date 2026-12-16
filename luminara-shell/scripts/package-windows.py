"""Assemble the Windows desktop ZIP from locked runtime and built shell files."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from zipfile import ZipFile, ZIP_DEFLATED

shell = Path(__file__).resolve().parents[1]
root = shell.parent
version = sys.argv[1].removeprefix("v")
if not re.fullmatch(r"[0-9]+[.][0-9]+[.][0-9]+", version):
    raise SystemExit("Expected a numeric release version")
runtime = shell / "node_modules/electron/dist"
archive = shell / "dist/Luminara-Desktop-win64.zip"
files = {}
for src in runtime.rglob("*"):
    rel = src.relative_to(runtime).as_posix()
    if src.is_file() and rel != "resources/default_app.asar":
        files["LuminaraDesktop.exe" if rel == "electron.exe" else rel] = src
for name in ["main/index.js", "main/web-preload.js", "main/shell-preload.js", "renderer/index.html"]:
    files["resources/app/dist/" + name] = shell / "dist" / name
for src in (shell / "dist/renderer/assets").iterdir():
    if src.suffix in {".png", ".css", ".js"}:
        files["resources/app/dist/renderer/assets/" + src.name] = src
icon = "src/renderer/assets/luminara-icon-256.png"
files["resources/app/" + icon] = shell / icon
for name in subprocess.check_output(["git", "ls-files", "chromium-forge/forge"], cwd=root, text=True).splitlines():
    if name.endswith(".py"):
        files["resources/" + name] = root / name
files["resources/luminara-shell/scripts/verify-shared-client.py"] = shell / "scripts/verify-shared-client.py"
files["LUMINARA-LICENSE.txt"] = root / "LICENSE"
files["THIRD_PARTY_NOTICES.md"] = root / "THIRD_PARTY_NOTICES.md"
files["Live-Lens.md"] = root / "docs/live-lens-comparisons.md"
files["docs/astro-source-review.md"] = shell.parent / "docs/astro-source-review.md"
with ZipFile(archive, "w", compression=ZIP_DEFLATED, compresslevel=5) as z:
    for name, src in sorted(files.items()):
        z.write(src, name)
    z.writestr("resources/app/package.json", json.dumps(dict(name="luminara-shell",
        productName="Luminara Browser", main="dist/main/index.js", version=version)))
    z.writestr("START-HERE.txt", "Extract all files, then run LuminaraDesktop.exe. Choose Model Council in the Team drawer or Compare tabs for Live Lens. "
               "Optional shared-tab tools require Python 3.12 and the Windows py launcher.")
# Use the runner workspace instead of Windows short-name TEMP paths.
with tempfile.TemporaryDirectory(dir=shell / "dist") as temp:
    dest = Path(temp)
    with ZipFile(archive) as z:
        z.extractall(dest)
    profile = dest / "test-profile"
    fixture = profile / "luminara-v4-config.json.tmp"
    fixture.mkdir(parents=True)
    (fixture / "smoke-sentinel").write_text("isolated settings failure fixture")
    env = dict(os.environ, LUMINARA_SMOKE_TEST="1")
    env.pop("ELECTRON_RUN_AS_NODE", None)
    # Child processes can retain pipe handles after the main process exits.
    # Wait on the executable itself, and keep logs even if startup times out.
    log = dest / "smoke.txt"
    env["ELECTRON_ENABLE_LOGGING"] = "1"
    with log.open("wb") as stream:
        try:
            result = subprocess.run([dest / "LuminaraDesktop.exe", "--user-data-dir=" + str(profile)],
                env=env, cwd=dest, stdin=subprocess.DEVNULL, stdout=stream, stderr=stream, timeout=120)
        finally:
            output = log.read_bytes()
            print(output[-5000:].decode(errors="replace"))
    if result.returncode or b'"SMOKE_OK"' not in output:
        raise SystemExit("Packaged desktop smoke failed")
with archive.open("rb") as f:
    digest = hashlib.file_digest(f, "sha256").hexdigest()
archive.with_suffix(".zip.sha256").write_text(f"{digest}  {archive.name}\n", encoding="ascii")
print(archive, digest)
