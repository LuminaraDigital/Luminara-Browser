// Isolated Electron fixture. All https responses are supplied in memory.
const { buildSync } = require("esbuild");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const assert = require("node:assert/strict");
if (!process.versions.electron) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "luminara-social-"));
  try {
    const flags = process.argv.includes("--record") ? ["--record"] : [];
    const r = require("node:child_process").spawnSync(
      require("electron"),
      [__filename, "--user-data-dir=" + temp, ...flags],
      {
        stdio: "inherit",
        timeout: 90000,
      },
    );
    if (r.error) throw r.error;
    process.exitCode = r.status ?? 1;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  }
  return;
}
const { app, BrowserWindow, session } = require("electron");
app
  .whenReady()
  .then(async () => {
    const mod = { exports: {} };
    const code = buildSync({
      entryPoints: ["src/main/board.ts"],
      bundle: true,
      platform: "node",
      format: "cjs",
      write: false,
    }).outputFiles[0].text;
    new Function("module", "require", code)(mod, require);
    const { BoardReads } = mod.exports;
    const partition = "social-tests";
    const s = session.fromPartition(partition);
    const win = new BrowserWindow({
      show: false,
      webPreferences: { partition, sandbox: true, backgroundThrottling: false },
    });
    const wc = win.webContents;
    const examples = [
      ["www.instagram.com/p/one", "article", "Instagram"],
      ["x.com/team/status/123", "div data-testid=tweetText", "X"],
      ["www.linkedin.com/posts/one", "div class=update-components-text", "LinkedIn"],
      ["www.tiktok.com/@one/video/123", "div data-e2e=video-desc", "TikTok"],
      ["www.douyin.com/video/123", "div data-e2e=video-desc", "Douyin"],
      ["www.xiaohongshu.com/explore/123", "div id=detail-desc", "Xiaohongshu"],
      ["mp.weixin.qq.com/s/one", "div id=js_content", "WeChat"],
      ["www.youtube.com/watch?v=one", "div id=description", "YouTube"],
      ["github.com/one/two", "article class=markdown-body", "GitHub"],
      ["podcasts.apple.com/us/podcast/one", "div data-testid=description", "Podcasts"],
      ["www.tiktok.com/@one", "div data-e2e=user-bio", "TikTok profile"],
      ["x.com/search?q=a", "article", "X search"],
    ];
    let html = "",
      url = "";
    s.protocol.handle(
      "https",
      (req) => new Response(req.url === url ? html : "", { headers: { "Content-Type": "text/html;charset=utf-8" } }),
    );
    const tabs = { getTabWebContents: () => wc, listTabs: () => [{ id: "tab", url, spaceId: "a" }] };
    const capture = new BoardReads({ getState: () => ({ activeSpaceId: "a", spaceEpoch: 0 }), getTabManager: () => tabs });
    const read = () => capture.read(capture.grant("a", [{ id: "tab", url }]), "tab");
    for (const [page, element, platform] of examples) {
      url = "https://" + page;
      html =
        "<main><nav>PRIVATE</nav><" +
        element +
        ">The studio opened last May.<form>PRIVATE</form><span hidden>PRIVATE</span><div contenteditable>PRIVATE</div></" +
        element.split(" ")[0] +
        '><a href="/team/status/124?token=private">post</a><a href="https://example.org/private">away</a></main>';
      await win.loadURL(url);
      const row = await read();
      assert.ok(row.adapter.startsWith(platform), row.adapter);
      assert.equal(row.excerpt, "The studio opened last May.", page);
      assert.ok(!JSON.stringify(row.links).includes("private"));
      if (page.startsWith("x.com/")) assert.deepEqual(row.links, ["https://x.com/team/status/124"]);
    }
    if (process.argv.includes("--record")) {
      const scripts = { exports: {} };
      const source = buildSync({
        entryPoints: ["src/main/page-scripts.ts"],
        bundle: true,
        platform: "node",
        format: "cjs",
        write: false,
      }).outputFiles[0].text;
      new Function("module", "require", source)(scripts, require);
      const trials = [];
      for (const [page, element, platform] of examples.slice(0, 10)) {
        url = "https://" + page;
        for (const layout of ["plain", "short navigation", "long navigation", "unknown"]) {
          const marker = "The studio opened last May.";
          const tag = layout === "unknown" ? "section" : element;
          const count = layout === "long navigation" ? 60 : layout === "short navigation" ? 6 : 0;
          html =
            "<nav>" +
            "Discover events and recommendations. ".repeat(count) +
            "</nav><main><" +
            tag +
            ">" +
            marker +
            "</" +
            tag.split(" ")[0] +
            "><aside>More stories</aside></main>";
          await win.loadURL(url);
          const generic = (await wc.executeJavaScript(scripts.exports.PAGE_EXTRACT_SCRIPT, true)).textExcerpt;
          const focused = await read();
          const summarize = (text) => ({ chars: text.length, retained: text.includes(marker) });
          assert.equal(focused.excerpt, layout === "unknown" ? "" : marker);
          assert.equal(!!focused.gap, layout === "unknown");
          trials.push({
            platform,
            layout,
            generic: summarize(generic),
            focused: summarize(focused.excerpt),
            gap: !!focused.gap,
          });
        }
      }
      fs.writeFileSync(
        "../docs/social-benchmark.json",
        JSON.stringify(
          {
            date: new Date().toISOString(),
            electron: process.versions.electron,
            trials,
          },
          null,
          2,
        ) + "\n",
      );
      for (const kind of ["generic", "focused"]) {
        const shared = trials.filter((t) => t.generic.retained && t.focused.retained);
        console.log(
          kind,
          trials.filter((t) => t[kind].retained).length,
          "hits of",
          trials.length,
          "characters on",
          shared.length,
          "shared hits",
          shared.reduce((sum, t) => sum + t[kind].chars, 0),
        );
      }
    }
    for (const [source, content] of [
      [
        "x.com/team",
        '<div class="group [--profile-avatar-size:4rem]"><div class="whitespace-pre-wrap">Public description</div></div>',
      ],
      ["podcasts.apple.com/us/podcast/example/id120", '<div class="show-info__description">Public description</div>'],
      [
        "github.com/org/project",
        '<div>Notifications not available</div><article class="markdown-body">Public description</article>',
      ],
    ]) {
      url = "https://" + source;
      html = "<main>" + content + "</main>";
      await win.loadURL(url);
      assert.equal((await read()).excerpt, "Public description");
      html = '<main aria-hidden="true">' + content + "</main>";
      await win.loadURL(url);
      const hidden = await read();
      assert.match(hidden.gap, /hidden behind/);
      assert.equal(hidden.excerpt, "");
    }
    url = "https://www.youtube.com/@example";
    html = "<main></main>";
    await win.loadURL(url);
    const token = capture.grant("a", [{ id: "tab", url }]);
    const pending = capture.read(token, "tab");
    setTimeout(() => capture.revoke(token), 100);
    await assert.rejects(pending, /revoked/);
    html =
      '<main></main><script>setTimeout(()=>document.querySelector("main").appendChild(document.createElement("yt-description-preview-view-model")).textContent="Delayed channel description",150)</script>';
    await win.loadURL(url);
    assert.equal((await read()).excerpt, "Delayed channel description");
    html = "<main><header>Channel profile</header></main><dialog open>Sign in</dialog>";
    await win.loadURL(url);
    assert.match((await read()).gap, /hidden behind/);
    url = "https://weixin.sogou.com/weixin?type=2&query=example";
    html = '<main><div class="news-list"><div class="txt-box">Article preview text</div></div></main>';
    await win.loadURL(url);
    assert.equal((await read()).excerpt, "Article preview text");
    url = "https://x.com/team/status/123";
    html =
      '<main><article><div data-testid=tweetText>Another unrelated post</div></article><article><a href="/team/status/123"><time>Yesterday</time></a><div data-testid=tweetText>The selected post</div></article></main>';
    await win.loadURL(url);
    assert.equal((await read()).excerpt, "The selected post");
    const selected = () => capture.read(capture.grant("a", [{ id: "tab", url, selection: true }]), "tab");
    html = "<main><section>Prefix The studio opened last May. Suffix</section><form>Never share this field</form></main>";
    await win.loadURL(url);
    assert.match((await read()).gap, /identify/);
    await wc.executeJavaScript(
      "const t = document.querySelector('section').firstChild; getSelection().setBaseAndExtent(t,7,t,34)",
    );
    const recovered = await selected();
    assert.equal(recovered.excerpt, "The studio opened last May.");
    assert.match(recovered.adapter, /selection/);
    assert.deepEqual(recovered.links, []);
    await wc.executeJavaScript("getSelection().selectAllChildren(document.querySelector('form'))");
    assert.equal((await selected()).excerpt, "");
    for (const [content, expected] of [
      ["<main>Unknown markup</main>", /identify/],
      ["<main>Log in to continue</main>", /Sign in/],
      ["<main>Too many requests</main>", /Rate/],
    ]) {
      html = content;
      await win.loadURL(url);
      assert.match((await read()).gap, expected);
    }
    console.log("PASS 12 rendered social fixtures, private fields, link boundaries, layout drift, sign-in and cooldown");
    app.exit(0);
  })
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
