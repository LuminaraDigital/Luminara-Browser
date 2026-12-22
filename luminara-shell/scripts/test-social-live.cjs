// Public pages only. No stored cookies, sign-in, account actions or model calls.
const { buildSync } = require("esbuild");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const assert = require("node:assert/strict");
if (!process.versions.electron) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lum-social-live-"));
  try {
    const r = require("node:child_process").spawnSync(require("electron"), [__filename, "--user-data-dir=" + dir], {
      stdio: "inherit",
      timeout: 180000,
    });
    if (r.error) throw r.error;
    process.exitCode = r.status ?? 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
  return;
}
const { app, BrowserWindow, session } = require("electron");
const mod = { exports: {} };
const code = buildSync({
  stdin: {
    contents: ["main/board", "shared/board", "main/page-scripts", "main/agent-share", "shared/social"]
      .map((p) => 'export * from "./src/' + p + '";')
      .join("\n"),
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
}).outputFiles[0].text;
new Function("module", "require", code)(mod, require);
const { BoardReads, emptyBoard, record, parseBoard, startAgent, socialTarget } = mod.exports;
const articles = process.env.LUMINARA_ARTICLE_CHECK === "1";
const pages = [
  "github.com/electron/electron",
  "podcasts.apple.com/us/podcast/ted-talks-daily/id160904630",
  "www.youtube.com/@GitHub",
  "www.instagram.com/instagram/",
  "x.com/github",
  "www.linkedin.com/company/github/",
  "www.tiktok.com/@tiktok",
  "www.douyin.com/search/music",
  "www.xiaohongshu.com/search_result?keyword=music",
  "weixin.sogou.com/weixin?type=2&query=music",
  "github.com/microsoft/vscode",
  "github.com/nodejs/node",
];
const delay = (n) => new Promise((r) => setTimeout(r, n));
const elapsed = (start) => +(performance.now() - start).toFixed(2);
const results = [],
  retained = [];
async function visit(page) {
  const url = "https://" + page;
  const target = socialTarget(new URL(url));
  const row = { page, site: target.site.name };
  results.push(row);
  const partition = "test-" + results.length;
  const s = session.fromPartition(partition);
  s.setPermissionRequestHandler((_w, _p, done) => done(false));
  s.setPermissionCheckHandler(() => false);
  s.on("will-download", (e) => e.preventDefault());
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  const wc = win.webContents;
  wc.setAudioMuted(true);
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("did-navigate", (_e, _u, status) => {
    row.http = status;
  });
  const start = performance.now();
  try {
    const ready = new Promise((resolve) => wc.once("dom-ready", () => resolve(true)));
    const nav = win.loadURL(url).then(
      () => true,
      (e) => {
        row.error = e.code;
        return e.code === "ERR_ABORTED" ? ready : false;
      },
    );
    if (!(await Promise.race([ready, nav, delay(articles ? 30000 : 16000).then(() => false)]))) {
      row.result = "Navigation failed or timed out";
      return;
    }
    await delay(articles ? 8500 : 2600);
    row.readyMs = elapsed(start);
    const actual = wc.getURL();
    const dest = new URL(actual);
    if (dest.protocol !== "https:" || dest.hostname !== new URL(url).hostname || dest.pathname !== new URL(url).pathname) {
      row.result = "Redirected";
      return;
    }
    if (!(row.http >= 200 && row.http < 300)) {
      row.result = "HTTP failure";
      return;
    }
    const tabs = { getTabWebContents: () => wc, listTabs: () => [{ id: "t", url: actual, spaceId: "test" }] };
    const reader = new BoardReads({ getState: () => ({ activeSpaceId: "test", spaceEpoch: 1 }), getTabManager: () => tabs });
    const before = performance.now();
    const r = await reader.read(reader.grant("test", [{ id: "t", url: actual }]), "t");
    row.captureMs = elapsed(before);
    row.result = r.gap || "Captured";
    row.chars = r.excerpt.length;
    row.links = r.links.length;
    if (!r.gap) {
      const board = parseBoard(
        JSON.stringify(record({ ...emptyBoard(), question: "What is this project about?" }, actual, r)),
      );
      assert.equal(board.leads[0].excerpt, r.excerpt);
      row.marker = /electron|visual studio code|node\.js|ted talks|github|instagram|tiktok|music|腾讯|开源/i.test(r.excerpt);
      if (row.marker && retained.length < 5) retained.push({ win, url: actual, page });
    }
  } finally {
    row.totalMs = elapsed(start);
    if (!retained.some((t) => t.win === win)) {
      wc.stop();
      win.destroy();
    }
    console.log(JSON.stringify(row));
  }
}
async function collect(mode) {
  const targets = retained.map(({ url }, i) => ({ id: String(i), url, spaceId: "test" }));
  const tabs = { getTabWebContents: (id) => retained[Number(id)].win.webContents, listTabs: () => targets };
  const reader = new BoardReads({ getState: () => ({ activeSpaceId: "test", spaceEpoch: 1 }), getTabManager: () => tabs });
  const token = reader.grant("test", targets);
  let board = { ...emptyBoard(), question: "What does each project, platform or show offer?" };
  const width = mode === "batch" ? 2 : 1;
  try {
    for (let i = 0; i < targets.length; i += width) {
      const group = targets.slice(i, i + width);
      const readings = await Promise.all(group.map((t) => reader.read(token, t.id)));
      for (const [j, r] of readings.entries()) {
        assert.ok(!r.gap, "Live page no longer readable");
        board = record(board, group[j].url, r);
      }
    }
  } finally {
    reader.revoke(token);
  }
  return parseBoard(JSON.stringify(board)).leads.map((l) => ({
    title: l.title,
    source: new URL(l.url).origin,
    text: l.excerpt,
  }));
}
async function benchmark() {
  if (retained.length < 2) return [];
  const trials = [];
  for (let i = -2; i < 10; i++) {
    const outputs = {};
    const trial = {};
    for (const mode of i % 2 ? ["batch", "serial"] : ["serial", "batch"]) {
      const begin = performance.now();
      const items = await collect(mode);
      trial[mode + "ReadMs"] = elapsed(begin);
      const grant = await startAgent({ kind: "research", items, allowDraft: false }, () => true);
      try {
        let id = 0;
        const call = async (method, params = {}) => {
          const res = await fetch(grant.connection.url, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: "Bearer " + grant.connection.token },
            body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
          });
          assert.equal(res.status, 200);
          return (await res.json()).result;
        };
        await call("initialize", { protocolVersion: "2025-06-18" });
        await call("tools/list");
        const tool = async (name, args) => JSON.parse((await call("tools/call", { name, arguments: args })).content[0].text);
        const indices = (await tool("search_selection", {})).map((r) => r.index);
        const read = [];
        if (mode === "batch") read.push(...(await tool("read_many", { indices })));
        else for (const index of indices) read.push(await tool("read_selection", { index }));
        outputs[mode] = read;
      } finally {
        grant.stop();
      }
      trial[mode] = elapsed(begin);
      assert.deepEqual(outputs[mode], items);
    }
    trial.equal = JSON.stringify(outputs.serial) === JSON.stringify(outputs.batch);
    if (i >= 0) trials.push(trial);
  }
  return trials;
}
app.on("window-all-closed", () => {});
app
  .whenReady()
  .then(async () => {
    const queue = articles
      ? [
          "www.youtube.com/watch?v=pBy1zgt0XPc",
          "mp.weixin.qq.com/s/B_t2lQm2c_tXl_dlYhosdA",
          "mp.weixin.qq.com/s/-UdHuDpqJL4OeavoTOA9yQ",
          "www.youtube.com/@GitHub",
        ]
      : pages.slice();
    async function worker() {
      while (queue.length) await visit(queue.shift());
    }
    const start = performance.now();
    await Promise.all([worker(), worker()]);
    const acquisitionMs = elapsed(start);
    const trials = articles ? [] : await benchmark();
    fs.writeFileSync(
      articles ? "../docs/live-social-articles.json" : "../docs/live-social-recheck.json",
      JSON.stringify(
        {
          date: new Date().toISOString(),
          electron: process.versions.electron,
          acquisitionMs,
          results,
          selection: retained.map((t) => t.page),
          trials,
        },
        null,
        2,
      ) + "\n",
    );
    for (const t of retained) t.win.destroy();
    app.exit(articles ? (results.every((r) => r.result === "Captured") ? 0 : 1) : trials.length ? 0 : 1);
  })
  .catch((e) => {
    console.error(e.name, e.message.slice(0, 140));
    app.exit(1);
  });
