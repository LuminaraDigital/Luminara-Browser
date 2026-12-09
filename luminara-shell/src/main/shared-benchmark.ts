import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { app, type WebContents } from "electron";
import { spawnForge } from "./shared-tab";
import { verifySharedTab } from "./shared-tab-smoke";
import type { TabManager } from "./tab-manager";

async function digest(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** The fixture owns both HTTP origins and timings. Grant credentials travel only on its private stdin. */
async function runSharedBenchmark(tabs: TabManager, out: string, pairs: number): Promise<void> {
  assert(Number.isInteger(pairs) && pairs > 0 && pairs <= 10);
  const child = spawnForge(["-m", "forge.benchmark_shared_host", "--stdio", "--out", out, "--host", "electron",
    "--pairs", String(pairs)]);
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  void closed.catch(() => {});
  child.stdin.on("error", () => {});
  child.stderr.resume();
  let selected: string | undefined;
  let grants = 0, done = false;
  try {
    for await (const line of createInterface({input:child.stdout})) {
      const frame = JSON.parse(line);
      if (frame.operation === "done") { done = true; break; }
      assert(frame.operation === "share" && ++grants <= pairs);
      const url = new URL(frame.url);
      assert(url.protocol === "http:" && url.hostname === "127.0.0.1" && Number(url.port) > 1023 &&
        !url.username && !url.password, "Benchmark fixture must use its own loopback origin");
      if (selected) tabs.closeTab(selected);
      selected = tabs.openTab("research", url.href).id;
      await tabs.waitForTabLoad(selected);
      const wc = tabs.getTabWebContents(selected);
      assert(wc && wc.getURL() === url.href);
      const connection = await tabs.sharing.share(selected, wc, true);
      child.stdin.write(JSON.stringify(connection) + "\n");
    }
    child.stdin.end();
    assert.equal(await closed, 0, "The external benchmark runner failed");
    assert(done && grants === pairs);
    const root = app.getAppPath();
    const assets = (await readdir(path.join(root, "dist/renderer/assets"))).sort();
    const files = ["dist/main/index.js", ...assets.map(name => "dist/renderer/assets/" + name)];
    const hashes = await Promise.all(files.map(async file => [file, await digest(path.join(root, file))]));
    await writeFile(path.join(out, "host-identity.json"), JSON.stringify({electron:process.versions.electron,
      chromium:process.versions.chrome, executable_sha256:await digest(process.execPath), bundles:Object.fromEntries(hashes)}, null, 2),
      {flag:"wx"});
  } finally {
    if (selected) tabs.closeTab(selected);
    if (child.exitCode === null) child.kill();
  }
}

export async function runBatchFixture(shell: WebContents, tabs: TabManager): Promise<boolean> {
  const out = process.env.LUMINARA_SHARED_BENCH_OUT;
  if (out) {
    await runSharedBenchmark(tabs, out, Number(process.env.LUMINARA_SHARED_BENCH_PAIRS || 10));
  } else if (process.env.LUMINARA_BATCH_SMOKE === "1") {
    await verifySharedTab(shell, tabs, true);
    console.log("[smoke] Real Electron site batch verified.");
  } else {
    return false;
  }
  app.exit(0);
  return true;
}
