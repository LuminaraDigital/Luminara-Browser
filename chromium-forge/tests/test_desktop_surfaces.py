"""Exercise the generated desktop UI without accessing a real profile or agent."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

from forge.luminara_ui import build_luminara_newtab_html, build_luminara_workspace_html
from forge.models import ForkProfile
from forge.portable import _write_offline_newtab_extension


ROOT = Path(__file__).resolve().parents[1]
CHROME = ROOT / "dist/luminara-browser-win64/App/chrome.exe"


class DesktopSurfaces(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.extension = Path(self.temp.name) / "home"
        profile = ForkProfile.load(ROOT / "fork.json")
        profile.agent_port = 37896
        _write_offline_newtab_extension(
            self.extension, profile,
            build_luminara_newtab_html(profile, agent_port=profile.agent_port),
            build_luminara_workspace_html(profile, agent_port=profile.agent_port),
        )

    def test_command_destinations(self):
        scripts = [p.read_text(encoding="utf8") for p in self.extension.glob("*.js")]
        for route in ("workspace", "settings", "inbox", "routines"):
            self.assertGreaterEqual(sum("newtab.html#" + route in s for s in scripts), 2)

    @unittest.skipUnless(CHROME.exists() and importlib.util.find_spec("playwright"), "Requires portable Chromium and Playwright")
    def test_navigation_and_approval_recovery(self):
        from playwright.sync_api import sync_playwright, expect

        decisions = []
        offline = False

        def respond(route):
            request = route.request
            result = {}
            if request.url.endswith("/inbox"):
                if offline:
                    route.fulfill(status=503, json={})
                    return
                if request.method == "POST":
                    decisions.append(request.post_data_json["action"])
                result["items"] = [] if decisions else [{"id": "test", "kind": "mutation", "title": "Review change"}]
            if request.url.endswith("/chat"):
                result["reply"] = "Test response"
            route.fulfill(json=result)

        with sync_playwright() as pw:
            context = pw.chromium.launch_persistent_context(
                Path(self.temp.name) / "profile", executable_path=CHROME, headless=True,
                ignore_default_args=["--disable-extensions"],
                args=[f"--disable-extensions-except={self.extension}", f"--load-extension={self.extension}"],
            )
            try:
                context.route("http://127.0.0.1:37896/**", respond)
                page = context.pages[0]
                page.set_default_timeout(7000)
                page.goto("chrome://newtab/")
                page.click("#openSettings")
                expect(page.locator("#inboxList .approval-card")).to_contain_text("Review change")
                page.click("#wall")
                page.click("[data-page=providers]")
                page.click("#backHome")
                expect(page.locator("#onboardingCard")).to_be_hidden()
                page.click("#openSettings")
                expect(page.locator("#wall")).to_have_attribute("aria-pressed", "false")
                page.set_viewport_size({"width": 410, "height": 800})
                self.assertTrue(page.evaluate("document.body.scrollWidth <= innerWidth"))
                offline = True
                page.select_option("#compactPage", "inbox")
                expect(page.locator("#inboxList")).to_contain_text("Could not refresh")
                offline = False
                page.locator("#inboxList").get_by_text("Retry").click()
                self.assertEqual(decisions, [])
                page.locator("#inboxList").get_by_text("Deny", exact=True).click()
                expect(page.locator("#inboxList")).to_contain_text("All caught up")
                self.assertEqual(decisions, ["deny"])
                page.select_option("#compactPage", "tasks")
                page.fill("#todoInput", "Research")
                page.press("#todoInput", "Enter")
                expect(page.locator("#todoList")).to_contain_text("Research")
                page.select_option("#compactPage", "workspace")
                page.click("[data-mode=team]")
                page.fill("#omniInput", "Test")
                page.click("#omniSubmit")
                expect(page.locator("#teamReplyCard")).to_contain_text("Test response")
            finally:
                context.close()
