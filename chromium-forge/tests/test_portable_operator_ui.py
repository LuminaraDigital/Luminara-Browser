"""Exercise the generated operator controls through an isolated native supervisor."""

import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import venv

from forge.agent_client import LuminaraAgentClient, LuminaraAPIError
from forge.benchmark_catalog import CatalogHandler, CatalogServer, serving
from forge.cdp_client import CDPBridge, CDPError
from forge.luminara_ui import build_luminara_newtab_html
from forge.models import ForkProfile
from forge.portable import _write_offline_newtab_extension
from forge.verifier_agentic import _pick_free_port


def eventually(check, message, timeout=20):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            value = check()
            if value:
                return value
        except (OSError, CDPError):
            pass
        time.sleep(.15)
    raise AssertionError(message)


def stage(root, forge, bundle, profile):
    shutil.copy2(bundle / "LuminaraBrowser.exe", root)
    # Create new mutable UI/key locations. The read-only runtime binaries can share
    # disk blocks with the cached portable build on the same volume.
    app = root / "App"
    app.mkdir()
    for src in (bundle / "App").iterdir():
        if src.is_file() and src.suffix.lower() in {".exe", ".dll", ".dat", ".bin", ".pak", ".manifest", ".json"}:
            try:
                os.link(src, app / src.name)
            except OSError:
                shutil.copy2(src, app / src.name)
    shutil.copytree(bundle / "App" / "locales", app / "locales")
    shutil.copytree(forge / "forge", root / "Agent" / "forge", ignore=shutil.ignore_patterns("__pycache__"))
    profile.save(root / "Agent" / "fork.json")
    page = build_luminara_newtab_html(profile, agent_port=profile.agent_port, cdp_port=profile.cdp_port)
    _write_offline_newtab_extension(app / "extensions" / "luminara-newtab", profile, page, "<title>Test workspace</title>")
    venv.EnvBuilder(with_pip=False).create(root / ".venv")


@unittest.skipUnless(os.name == "nt", "Win32 supervisor")
class PortableOperatorUITests(unittest.TestCase):
    def test_operator_window_grants_and_revokes_one_catalog(self):
        forge = Path(__file__).resolve().parents[1]
        bundle = forge / "dist" / "luminara-browser-win64"
        if not (bundle / "LuminaraBrowser.exe").is_file() or not (bundle / "App" / "chrome.exe").is_file():
            self.skipTest("Assembled portable browser required")
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as scratch:
            root = Path(scratch)
            cdp_port = _pick_free_port()
            agent_port = _pick_free_port()
            while cdp_port == agent_port:
                agent_port = _pick_free_port()
            profile = ForkProfile(agent_port=agent_port, cdp_port=cdp_port,
                                  extra_cli_switches=["--headless=new", "--no-first-run", "--disable-gpu"])
            stage(root, forge, bundle, profile)
            cmd = [str(root / "LuminaraBrowser.exe"), "--portable", "--no-tray"]
            home = root / "test-home"
            home.mkdir()
            env = {**os.environ, "USERPROFILE": str(home), "LUMINARA_AGENT_TOKEN": secrets.token_hex(32),
                   "LOCALAPPDATA": str(home / "Local"), "PATH": str(Path(sys.executable).parent) + os.pathsep + os.environ["PATH"]}
            proc = subprocess.Popen(cmd, env=env, cwd=root, creationflags=subprocess.CREATE_NO_WINDOW)
            try:
                self.exercise(cdp_port, agent_port)
            finally:
                subprocess.run([*cmd, "--quit"], env=env, cwd=root, timeout=10, check=True)
                proc.wait(timeout=25)

    def exercise(self, cdp_port, agent_port):
        fixture = CatalogServer(("127.0.0.1", 0), CatalogHandler)
        fixture.reset({"/share": b"<title>Share fixture</title><table><tr><th>SKU</th><th>Price</th></tr>"
                                 b"<tr><td>live-portable</td><td>23.50</td></tr></table>"})
        cdp = CDPBridge(port=cdp_port)
        self.addCleanup(cdp.close)
        with serving(fixture) as origin:
            def find_home():
                for tab in cdp.list_tabs(include_extensions=True):
                    if cdp.evaluate_js(tab["target_id"], "Boolean(document.querySelector('#shareDialog'))"):
                        return tab["target_id"]
                return None
            home = eventually(find_home, "Supervisor did not open the bundled New Tab operator page")
            cdp.open_tab(origin + "/share", background=True)
            def open_share():
                return cdp.evaluate_js(home, """(async()=>{
                  await syncDaemon();
                  const row = [...document.querySelectorAll('#liveTabsList .row-item')].find(r=>r.textContent.includes('Share fixture'));
                  const button = row && [...row.querySelectorAll('button')].find(b=>b.textContent==='Share read-only');
                  if (button) button.click();
                  return !!button;
                })()""")
            eventually(open_share, "Operator could not select the live tab from the new-tab page")
            cdp.evaluate_js(home, "document.querySelector('#shareIssue').click()")
            eventually(lambda: cdp.evaluate_js(home, "!document.querySelector('#shareCopy').hidden"),
                       "Operator did not receive a scoped connection")
            # Capture the explicit copy action inside this disposable page to avoid touching the system clipboard.
            connection = cdp.evaluate_js(home, """(async()=>{
              let copied;
              Object.defineProperty(navigator.clipboard,'writeText',{value:async(value)=>{copied=value;}});
              await document.querySelector('#shareCopy').onclick();
              return JSON.parse(copied);
            })()""")
            self.assertNotEqual(connection["base_url"], f"http://127.0.0.1:{agent_port}")
            client = LuminaraAgentClient(connection["base_url"], token=connection["token"])
            rows = client.extract(target_id=connection["target_id"])["data"]["extracted"]["rows"]
            self.assertEqual(rows[0]["SKU"], "live-portable")
            with self.assertRaises(LuminaraAPIError):
                client.act("click", ref="e1", target_id=connection["target_id"])
            cdp.evaluate_js(home, "document.querySelector('#shareStop').click()")
            eventually(lambda: cdp.evaluate_js(home, "document.querySelector('#shareStatus').textContent.includes('revoked')"),
                       "Operator revoke did not complete")
            with self.assertRaises(LuminaraAPIError) as revoked:
                client.connect()
            self.assertEqual(revoked.exception.status, 401)
