"""Run with python cloudflare/tests/start_page.py and Playwright + Chrome."""
from pathlib import Path
from playwright.sync_api import sync_playwright

public = Path(__file__).resolve().parents[1] / "public"


def serve(route):
    path = route.request.url.split("https://start.test/")[-1]
    if path == "api/pi":
        if route.request.post_data_json == {"message": "offline"}:
            return route.fulfill(status=503, json={"error": "Offline"})
        assert route.request.post_data_json == {"message": "compare engines"}
        return route.fulfill(json={"answer": "<b>Answer</b>", "searches": ["engine comparison"]})
    if path in ("", "app.js", "browser.css", "icon48.png", "icon128.png", "lake.png"):
        return route.fulfill(path=public / (path or "index.html"))
    route.abort()


with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome")
    page = browser.new_page()
    page.set_default_timeout(4000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("**/*", serve)
    page.goto("https://start.test/")
    for width in (320, 768, 1024, 1440):
        page.set_viewport_size({"width": width, "height": 850})
        assert page.evaluate("document.body.scrollWidth <= innerWidth")
        assert page.locator("#search").is_visible()
    page.screenshot(path="build/luminara-start.png")
    page.fill("#search input", "compare engines")
    page.click("#ask")
    page.click("#chat button")
    page.wait_for_selector("#thread a")
    assert page.locator("#thread b").count() == 0
    assert page.locator("#thread a").get_attribute("href").endswith("q=engine%20comparison")
    page.click("#add")
    assert page.locator("#thread").inner_text() == ""
    page.locator(".tab button").first.click()
    assert "<b>Answer</b>" in page.locator("#thread").inner_text()
    page.click("#clear")
    page.fill("textarea", "offline")
    page.click("#chat button")
    page.get_by_text("Review as web search").click()
    assert page.locator("#search input").input_value() == "offline"
    page.click("#shortcut")
    page.fill("[aria-label=Name]", "Sample")
    page.fill("[aria-label=Website]", "javascript:alert(1)")
    page.click("#save .pi")
    assert page.locator("dialog").is_visible()
    page.fill("[aria-label=Website]", "example.org")
    page.click("#save .pi")
    page.reload()
    assert page.locator(".saved").get_attribute("href") == "https://example.org/"
    assert not errors, errors
    browser.close()
