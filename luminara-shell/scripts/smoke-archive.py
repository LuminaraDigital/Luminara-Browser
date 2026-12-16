"""Smoke-test the packaged desktop and hash those exact bytes."""
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from zipfile import ZipFile

archive = Path(sys.argv[1]).resolve()
# Use the runner workspace instead of Windows short-name TEMP paths.
with tempfile.TemporaryDirectory(dir=archive.parent) as temp:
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
