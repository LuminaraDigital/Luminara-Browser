"""Assemble the Windows desktop ZIP from locked runtime and built shell files."""
import json
from pathlib import Path
import re
import subprocess
import sys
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
for name in ["main/index.js", "main/machine-guard.js", "main/checkpoint-worker.js", "main/web-preload.js", "main/shell-preload.js", "renderer/index.html"]:
    files["resources/app/dist/" + name] = shell / "dist" / name
for src in (shell / "dist/renderer/assets").iterdir():
    if src.suffix in {".png", ".webp", ".css", ".js"}:
        files["resources/app/dist/renderer/assets/" + src.name] = src
icon = "src/renderer/assets/luminara-icon-256.png"
files["resources/app/" + icon] = shell / icon
for name in subprocess.check_output(["git", "ls-files", "chromium-forge/forge"], cwd=root, text=True).splitlines():
    if name.endswith(".py"):
        files["resources/" + name] = root / name
files["resources/luminara-shell/scripts/verify-shared-client.py"] = shell / "scripts/verify-shared-client.py"
files["LUMINARA-LICENSE.txt"] = root / "LICENSE"
files["THIRD_PARTY_NOTICES.md"] = root / "THIRD_PARTY_NOTICES.md"
files["MAIL-NOTICES.txt"] = shell / "MAIL-NOTICES.txt"
files["docs/remy-research-controls.md"] = root / "docs/remy-research-controls.md"
files["docs/pi-machine.md"] = root / "docs/pi-machine.md"
files["docs/research-and-mail.md"] = root / "docs/research-and-mail.md"
files["docs/rea-integration-review.md"] = root / "docs/rea-integration-review.md"
files["docs/saved-logins.md"] = root / "docs/saved-logins.md"
files["docs/tab-session-restore.md"] = root / "docs/tab-session-restore.md"
files["Live-Lens.md"] = root / "docs/live-lens-comparisons.md"
files["docs/astro-source-review.md"] = shell.parent / "docs/astro-source-review.md"
with ZipFile(archive, "w", compression=ZIP_DEFLATED, compresslevel=5) as z:
    for name, src in sorted(files.items()):
        z.write(src, name)
    z.writestr("resources/app/package.json", json.dumps(dict(name="luminara-shell",
        productName="Luminara Browser", main="dist/main/index.js", version=version)))
    z.writestr("START-HERE.txt", "Extract all files, then run LuminaraDesktop.exe. Choose Remy > Browser & computer for research controls, Model Council in the Team drawer or Compare tabs for Live Lens. "
               "Optional shared-tab tools require Python 3.12 and the Windows py launcher.")
subprocess.run([sys.executable, shell / "scripts/smoke-archive.py", archive], check=True)
