import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { WebContents } from "electron";
import { finishedDownloads } from "./session-guards";

/** Drives the machine view through the real shell: pick up a download, run, type, close, check the receipt. */
export async function verifyMachine(shell: WebContents, userData: string): Promise<void> {
  const home = path.join(userData, "machine"), file = path.join(userData, "Setup.exe");
  fs.writeFileSync(file, "smoke");
  finishedDownloads.emit("risky", { spaceId: "research", path: file, from: "downloads.example" });
  await shell.executeJavaScript(`(async () => {
    // The smoke window is never shown, and the view stops drawing while hidden.
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    const wait = async (what, check) => {
      for (let i = 0; i < 200; i++) { const found = check(); if (found) return found; await new Promise(r => setTimeout(r, 25)); }
      throw new Error("Machine view: " + what + " | " + document.querySelector(".machine")?.innerText);
    };
    const button = name => [...document.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") || b.textContent).trim() === name && !b.disabled);
    (await wait("rail entry", () => button("Machine"))).click();
    (await wait("waiting download", () => button("Use Setup.exe"))).click();
    await wait("file port", () => document.querySelector(".machine-port[data-filled=true]:nth-child(2)"));
    await wait("compatibility hint", () => document.querySelector(".machine-guide")?.innerText.includes("Windows installer"));
    await wait("resources", () => document.querySelector(".machine-spec")?.innerText.includes("RAM"));
    (await wait("start", () => button("Start machine"))).click();
    const canvas = await wait("picture", () => document.querySelector(".machine-screen canvas[data-drawn=true]"));
    (await wait("expand", () => button("Expand display"))).click();
    await wait("wide mode", () => document.querySelector(".machine[data-wide=true]"));
    (await wait("restore", () => button("Show activity"))).click();
    const row = () => canvas.getContext("2d").getImageData(450, 393, 1, 1).data[0];
    const before = row();
    (await wait("boot key", () => button("Send Enter"))).click();
    await wait("guest responded to Enter", () => row() !== before);
    canvas.focus();
    canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", bubbles: true, cancelable: true }));
    canvas.blur();
    (await wait("close", () => button("Close machine"))).click();
    (await wait("confirm", () => button("Discard and close"))).click();
    await wait("receipt", () => document.querySelector(".machine-receipt")?.innerText.includes("Deleted and checked"));
    delete document.hidden;
    button("Home").click();
  })()`);
  assert.deepEqual(fs.readdirSync(path.join(home, "runs")), [], "a closed machine must leave no working files");
  assert.equal(fs.readFileSync(file, "utf8"), "smoke", "the original download must be untouched");
  console.log("[smoke] Disposable machine pick up, run, input, disposal and receipt PASS");
}
