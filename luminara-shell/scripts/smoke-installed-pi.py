"""Live Windows release check. Sends two synthetic prompts to the production Pi gateway."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "chromium-forge"))
from forge.desktop_installer import install_desktop_app


def ask(page, expected):
    with page.expect_response("https://browser.luminarasuite.com/api/pi", timeout=45000) as response:
        page.click("#piForm button")
    if response.value.status != 200:
        raise RuntimeError(f"Hosted Pi returned HTTP {response.value.status}")
    data = response.value.json()
    if data.get("provider") not in ("Groq", "NVIDIA NIM") or expected not in data.get("answer", ""):
        raise RuntimeError("No valid response from an approved provider")
    expect(page.locator("#piLog")).to_contain_text(expected)
    print("Pi response verified from", data["provider"])
    return data["provider"]


def check(archive, tmp):
    source = tmp / "source"
    with ZipFile(archive) as package:
        package.extractall(source)
    installed = tmp / "installed"
    result = install_desktop_app(
        source, install_dir=installed, user_data_root=tmp / "data",
        start_menu_dir=tmp / "start", desktop_dir=tmp / "desktop", register_os=False,
    )
    if not result["ok"]:
        raise RuntimeError("Clean installation failed")
    app = installed / "App"
    extensions = ",".join(str(m.parent) for m in (app / "extensions").glob("*/manifest.json"))
    with sync_playwright() as pw:
        context = pw.chromium.launch_persistent_context(
            tmp / "profile", executable_path=app / "chrome.exe", headless=True,
            ignore_default_args=["--disable-extensions"],
            args=["--no-first-run", "--disable-extensions-except=" + extensions, "--load-extension=" + extensions],
        )
        try:
            page = context.pages[0]
            page.goto("chrome://newtab/")
            page.fill("#omniInput", "What is 11 times 9? Answer with digits.")
            page.click("#openPi")
            first = ask(page, "99")
            page.click("#closePi")
            page.click("#openSettings")
            expect(page.locator("#deskTitle")).to_contain_text("Settings")
            page.click("[data-page=workspace]")
            expect(page.locator("#deskTitle")).to_contain_text("Agent workspace")
            for worker in context.service_workers:
                if not worker.url.startswith("chrome-extension://"):
                    continue
                panel = worker.evaluate("chrome.runtime.getManifest().side_panel?.default_path")
                if panel:
                    page.goto(worker.url.rsplit("/", 1)[0] + "/" + panel)
                    page.click("#askPi")
                    page.fill("#piForm textarea", "What is 13 plus 8? Answer with digits.")
                    second = ask(page, "21")
                    if {first, second} != {"Groq", "NVIDIA NIM"}:
                        raise RuntimeError("Fresh installation did not reach both live providers")
                    return
            raise RuntimeError("Installed Pi side panel missing")
        finally:
            context.close()


if __name__ == "__main__":
    with TemporaryDirectory(ignore_cleanup_errors=True) as directory:
        check(Path(sys.argv[1]), Path(directory))
