"""Exercise the generated operator controls through an isolated native supervisor."""

from contextlib import contextmanager
import json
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


@contextmanager
def operator_host():
    forge = Path(__file__).resolve().parents[1]
    bundle = forge / "dist" / "luminara-browser-win64"
    if os.name != "nt" or not all(path.is_file() for path in (bundle / "LuminaraBrowser.exe", bundle / "App" / "chrome.exe")):
        raise unittest.SkipTest("Assembled Win32 portable browser required")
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
               "APPDATA": str(home / "Roaming"), "LOCALAPPDATA": str(home / "Local"),
               "PATH": str(Path(sys.executable).parent) + os.pathsep + os.environ["PATH"]}
        proc = subprocess.Popen(cmd, env=env, cwd=root, creationflags=subprocess.CREATE_NO_WINDOW)
        cdp = CDPBridge(port=cdp_port)
        try:
            def find_home():
                for tab in cdp.list_tabs(include_extensions=True):
                    if cdp.evaluate_js(tab["target_id"], "Boolean(document.querySelector('#shareDialog'))"):
                        return tab["target_id"]
                return None

            operator = eventually(find_home, "Supervisor did not open the bundled New Tab operator page")
            yield cdp, operator, agent_port
        finally:
            cdp.close()
            subprocess.run([*cmd, "--quit"], env=env, cwd=root, timeout=10, check=True)
            proc.wait(timeout=25)


@contextmanager
def share_fixture(host, url, *, site_batch):
    cdp, operator, port = host
    tid = cdp.open_tab(url, background=True)["target_id"]
    try:
        def open_share():
            return cdp.evaluate_js(operator, """(async (url)=>{
              await syncDaemon();
              const rows = [...document.querySelectorAll('#liveTabsList .row-item')].filter(row=>
                row.querySelector('.tab-link .mono')?.textContent === url.slice(0,70));
              const button = rows.length === 1 && [...rows[0].querySelectorAll('button')].find(b=>b.textContent==='Share read-only');
              if (button) button.click();
              return !!button;
            })(""" + json.dumps(url) + ")")

        eventually(open_share, "Operator could not select the live fixture URL")
        if site_batch:
            cdp.evaluate_js(operator, "document.querySelector('#shareBatch').click()")
        if cdp.evaluate_js(operator, "document.querySelector('#shareBatch').checked") != site_batch:
            raise AssertionError("Site batch checkbox has the wrong state")
        cdp.evaluate_js(operator, "document.querySelector('#shareIssue').click()")
        eventually(lambda: cdp.evaluate_js(operator, "!document.querySelector('#shareCopy').hidden"),
                   "Operator did not receive a scoped connection")
        # Install the interceptor before invoking the real Copy control. Each grant captures its own result.
        connection = cdp.evaluate_js(operator, """(async()=>{
          let copied;
          Object.defineProperty(navigator.clipboard,'writeText',{configurable:true,value:async(value)=>{copied=value;}});
          await document.querySelector('#shareCopy').onclick();
          return JSON.parse(copied);
        })()""")
        if connection["base_url"] == f"http://127.0.0.1:{port}":
            raise AssertionError("Operator returned its privileged management endpoint")
        client = LuminaraAgentClient(connection["base_url"], token=connection["token"])
        data = client.connect()["data"]
        tabs = data["browser"]["tabs"]
        if (len(tabs) != 1 or tabs[0]["target_id"] != connection["target_id"] or tabs[0]["url"] != url or
                ("scrape" in data["capabilities"]["operations"]) != site_batch):
            raise AssertionError("Discovered scope differs from the selected document or site batch choice")
        try:
            yield client
        finally:
            cdp.evaluate_js(operator, "document.querySelector('#shareStop').click()")
            eventually(lambda: cdp.evaluate_js(operator, "document.querySelector('#shareStatus').textContent.includes('revoked')"),
                       "Operator revoke did not complete")
            cdp.evaluate_js(operator, "document.querySelector('#shareClose').click()")
            try:
                client.connect()
            except LuminaraAPIError as exc:
                if exc.status != 401:
                    raise
            else:
                raise AssertionError("Revoked client still connected")
    finally:
        cdp.close_tab(tid)


@unittest.skipUnless(os.name == "nt", "Win32 supervisor")
class PortableOperatorUITests(unittest.TestCase):
    def test_keyboard_share_retains_focus_after_refresh_in_narrow_window(self):
        fixture = CatalogServer(("127.0.0.1", 0), CatalogHandler)
        fixture.reset({"/keys": b"<title>Keyboard fixture</title>"})
        with serving(fixture) as origin, operator_host() as (cdp, operator, _):
            target = cdp.open_tab(origin + "/keys", background=True)["target_id"]
            trigger = json.dumps("share-" + target)

            def press(name, key_code, text=""):
                cdp.run_session(operator, [
                    ("Input.dispatchKeyEvent", {"type": event, "key": name, "code": name,
                                                "windowsVirtualKeyCode": key_code,
                                                "text": text if event == "keyDown" else ""})
                    for event in ("keyDown", "keyUp")
                ])

            try:
                cdp.run_session(operator, [("Emulation.setDeviceMetricsOverride",
                                            {"width": 360, "height": 740, "deviceScaleFactor": 1, "mobile": False})])
                def focus_row():
                    return cdp.evaluate_js(operator, "(async () => {await syncDaemon(); const b=document.getElementById(" +
                                           json.dumps("focus-" + target) + "); if(b) b.focus(); return !!b;})()")

                eventually(focus_row, "Live tab did not appear")
                press("Tab", 9)
                self.assertEqual(cdp.evaluate_js(operator, "document.activeElement.id"), "share-" + target)
                cdp.evaluate_js(operator, "syncDaemon()")
                self.assertTrue(cdp.evaluate_js(operator, "document.activeElement.id === " + trigger))
                press("Enter", 13, "\r")
                self.assertTrue(cdp.evaluate_js(operator, "document.querySelector('#shareDialog').open"))
                self.assertTrue(cdp.evaluate_js(operator, """[...document.querySelectorAll('#shareDialog, #shareDialog button:not([hidden]), #shareBatch')].every(el => {
                  const r=el.getBoundingClientRect(); return r.width>0 && r.left>=0 && r.right<=innerWidth;
                })"""))
                cdp.evaluate_js(operator, "syncDaemon()")
                press("Escape", 27)
                eventually(lambda: cdp.evaluate_js(operator, "document.activeElement.id === " + trigger),
                           "Closing the refreshed dialog lost keyboard focus")
                press("Enter", 13, "\r")
                cdp.close_tab(target)
                target = None
                cdp.evaluate_js(operator, "syncDaemon()")
                press("Escape", 27)
                eventually(lambda: cdp.evaluate_js(operator, "document.activeElement.id === 'liveTabsList'"),
                           "Closing the dialog after its tab disappeared lost keyboard focus")
            finally:
                if target:
                    cdp.close_tab(target)

    def test_operator_window_grants_and_revokes_one_catalog(self):
        fixture = CatalogServer(("127.0.0.1", 0), CatalogHandler)
        fixture.reset({"/share": b"<title>Share fixture</title><table><tr><th>SKU</th><th>Price</th></tr>"
                                 b"<tr><td>live-portable</td><td>23.50</td></tr></table>"})
        with serving(fixture) as origin, operator_host() as host:
            with share_fixture(host, origin + "/share", site_batch=False) as client:
                target = client.connect()["data"]["browser"]["tabs"][0]["target_id"]
                rows = client.extract(target_id=target)["data"]["extracted"]["rows"]
                self.assertEqual(rows[0]["SKU"], "live-portable")
                with self.assertRaises(LuminaraAPIError):
                    client.act("click", ref="e1", target_id=target)
            with share_fixture(host, origin + "/share", site_batch=True) as client:
                ticket = client.start_batch([origin + "/share"])["data"]
                page = eventually(lambda: (r if (r := client.batch_progress(ticket)["data"])["status"] == "COMPLETED" else None),
                                  "Operator-issued site grant could not finish a one-source batch")
                self.assertEqual(page["items"][0]["rows"][0]["SKU"], "live-portable")
