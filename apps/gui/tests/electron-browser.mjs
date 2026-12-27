import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron } from "playwright";

async function serve(handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

const stateDir = await mkdtemp(join(tmpdir(), "autonomics-electron-test-"));
const agent = "/root/browser-test";
const token = "desktop-test-gateway-token";
const records = [];
const uploads = [];
let failUpload = false;
const gateway = await serve(async (request, response) => {
  const pathname = new URL(request.url, "http://localhost").pathname;
  if (pathname.startsWith("/api/v1/")) {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401, { "Content-Type": "application/json" });
      return response.end('{"error":"Unauthorized"}');
    }
    if (pathname === "/api/v1/events") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      return response.write(": connected\n\n");
    }
    response.setHeader("Content-Type", "application/json");
    if (pathname === "/api/v1/bib/articles/manual") {
      const article = JSON.parse(await new Response(request).text());
      article.id = "saved";
      records.push(article);
      return response.end(JSON.stringify({ article }));
    }
    if (pathname === "/api/v1/bib/search/v2") {
      return response.end(JSON.stringify({ hits: [{ article_id: "saved", title: "Saved paper" }] }));
    }
    if (pathname === "/api/v1/bib/articles/saved") return response.end('{"fulltext":{"key":"original"}}');
    if (pathname === "/api/v1/bib/articles/saved/attachments") {
      if (failUpload) {
        response.statusCode = 503;
        return response.end('{"error":"Test upload interrupted"}');
      }
      uploads.push(await new Response(request, { headers: request.headers }).formData());
      return response.end("{}");
    }
    if (pathname === "/api/v1/state") return response.end(JSON.stringify({
      last_seq: 0, agents: [{ path: agent, agent_id: "browser-test", status: "Idle" }],
      contexts: { [agent]: { id: "main", title: "Main" } }, display_settings: {},
    }));
    if (pathname === "/api/v1/wiki/entries") return response.end('{"entries":[]}');
    if (pathname === "/api/v1/wiki/tasks") return response.end('{"tasks":[]}');
    if (pathname === "/api/v1/acp/sessions" || pathname === "/api/v1/acp/harnesses" ||
      pathname === "/api/v1/acp/workspaces" || pathname === "/api/v1/acp/presets") return response.end("[]");
    if (pathname === "/api/v1/acp/usage") return response.end(JSON.stringify({
      providers: {}, credentials: {}, refreshing: false,
      preferences: { pinned_providers: [], enabled_providers: {}, status_bar_windows: {}, status_bar_mode: "selected" },
    }));
    if (pathname === "/api/v1/storage/agents") return response.end("[]");
    if (pathname.endsWith("/context")) return response.end(JSON.stringify({
      agent_id: "browser-test", active_context: { id: "main", title: "Main" },
    }));
    return response.end("{}");
  }
  const asset = pathname === "/" ? "index.html" : pathname.slice(1);
  if (asset !== "index.html" && asset !== "icons/autonomics.svg" && !/^assets\/[a-zA-Z0-9_.-]+$/.test(asset)) {
    response.writeHead(404);
    return response.end();
  }
  try {
    const bytes = await readFile(new URL(`../dist/${asset}`, import.meta.url));
    const mime = asset.endsWith(".html") ? "text/html"
      : asset.endsWith(".css") ? "text/css"
      : asset.endsWith(".svg") ? "image/svg+xml"
      : /\.m?js$/.test(asset) ? "text/javascript"
      : "application/octet-stream";
    response.writeHead(200, { "Content-Type": mime });
    response.end(bytes);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    response.writeHead(404);
    response.end();
  }
});
const inlineIcon = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' fill='%2322c55e'/%3E%3C/svg%3E";
const samplePdf = Buffer.from(
  "%PDF-1.4\n" +
  "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n" +
  "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n" +
  "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n" +
  "4 0 obj << /Length 44 >> stream\nBT /F1 18 Tf 20 100 Td (Hello PDF!) Tj ET\nendstream endobj\n" +
  "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n" +
  "xref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000241 00000 n \n0000000335 00000 n \n" +
  "trailer << /Size 6 /Root 1 0 R >>\nstartxref\n405\n%%EOF\n",
);
let hardReloadRequests = 0;
const fixture = await serve((request, response) => {
  if (request.url === "/" && request.headers["cache-control"] === "no-cache") hardReloadRequests++;
  if (request.url === "/slow") return;
  if (request.url.startsWith("/sample.pdf")) {
    response.writeHead(200, {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="sample.pdf"',
    });
    response.end(samplePdf);
    return;
  }
  if (request.url.startsWith("/download/")) {
    const slow = request.url === "/download/slow";
    response.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": 'attachment; filename="report.txt"',
      "X-Content-Type-Options": "nosniff",
      "Content-Length": slow ? 1000000 : Buffer.byteLength(request.url),
    });
    if (slow) response.write(Buffer.alloc(4096, 65));
    else response.end(request.url);
    return;
  }
  if (request.url === "/favicon.svg") {
    response.writeHead(200, { "Content-Type": "image/svg+xml" });
    return response.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#3b82f6"/></svg>');
  }
  if (request.url === "/favicon.ico") {
    response.writeHead(404);
    return response.end();
  }
  response.writeHead(200, { "Content-Type": "text/html" });
  const pages = {
    "/second": `<link rel="icon" href="${inlineIcon}"><title>Second fixture</title><h1>Second page</h1>`,
    "/third": "<title>Third fixture</title><h1>Third page</h1>",
    "/fourth": "<title>Fourth fixture</title><h1>Fourth page</h1>",
    "/fifth": "<title>Fifth fixture</title><h1>Fifth page</h1>",
    "/memory": '<title>Memory fixture</title><input id="draft"><h1>Memory page</h1>',
    "/memory-other": "<title>Memory foreground</title><h1>Foreground page</h1>",
    "/sixth": "<title>Sixth fixture</title><h1>Sixth page</h1>",
    "/m2": `<title>M2 fixture</title>
      <div style="position:relative; padding:16px;">
        <button id="trusted-btn" onclick="this.dataset.trusted = String(event.isTrusted)">Trusted</button>
        <div style="position:relative; width:140px; height:40px; margin-top:8px;">
          <button id="occluded-btn" style="width:140px; height:40px;">Hidden Behind</button>
          <div id="blocker" style="position:absolute; inset:0; background:rgba(0,0,0,0.2);"></div>
        </div>
        <input id="ctrl-input" aria-label="Controlled input" />
        <select id="color-sel" aria-label="Favorite color"><option value="red">Red</option><option value="blue">Blue</option></select>
        <input id="agree-box" type="checkbox" aria-label="Agree box" />
        <button id="alert-btn" onclick="alert('Hello from M2')">Alert</button>
        <button id="confirm-btn" onclick="document.getElementById('dialog-out').textContent = String(confirm('Proceed?'))">Confirm</button>
        <button id="err-btn" onclick="console.error('m2 boom')">Log Error</button>
        <button id="delay-btn" onclick="setTimeout(() => { const d = document.createElement('div'); d.id = 'delayed'; d.textContent = 'Ready now'; document.body.append(d); }, 120)">Delay</button>
        <span id="dialog-out"></span>
      </div>`,
    "/pdf-embed": '<title>Embedded PDF</title><iframe src="/sample.pdf" width="600" height="400"></iframe>',
    "/pdf-blob": '<title>Blob PDF</title><script>fetch("/sample.pdf").then(r => r.blob()).then(b => { const f = document.createElement("iframe"); f.src = URL.createObjectURL(b); f.width = 600; f.height = 400; document.body.append(f); });</script>',
    "/pdf-untrusted": '<title>Untrusted extension</title><iframe src="chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html"></iframe><iframe src="chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/00000000-0000-0000-0000-000000000000"></iframe>',
  };
  response.end(pages[request.url]
    ?? '<link rel="icon" href="/favicon.svg"><title>First fixture</title><meta name="citation_pdf_url" content="/sample.pdf"><meta name="citation_doi" content="10.1234/example"><p id="passage">Visible fixture text</p><input id="note" aria-label="Shared note"><input id="secret" aria-label="Password" type="password" value="fixture-credential"><a id="next" href="/second" data-private="fixture-private-attribute">Next</a><a id="blank" href="/third" target="_blank">Third</a><a id="bg" href="/fifth">Fifth</a><p>Find needle, then another needle.</p><button id="ax-action" aria-label="Semantic action" onclick="this.dataset.clicked = &quot;yes&quot;">Press</button>');
});

function launchDesktop(idleMs = 0) {
  return _electron.launch({
    args: [`--user-data-dir=${join(stateDir, "profile")}`, "electron/main.cjs"],
    chromiumSandbox: true,
    colorScheme: null,
    env: {
      ...process.env,
      AUTONOMICS_STATE_DIR: stateDir,
      AUTONOMICS_BROWSER_IDLE_MS: String(idleMs),
      AUTONOMICS_HTTP_API_ADDR: new URL(gateway.origin).host,
      AUTONOMICS_HTTP_API_TOKEN: token,
    },
  });
}

let app;
try {
  app = await launchDesktop();
  const shell = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setContentSize(1280, 800);
  });
  await shell.setViewportSize({ width: 1280, height: 800 });
  shell.setDefaultTimeout(15000);
  shell.on("pageerror", error => console.error(error));
  await shell.locator("main[data-workbench]").waitFor();
  await shell.locator("nav").first().getByRole("button", { name: "Settings", exact: true }).click();
  const settings = shell.locator("[data-settings-shell]");
  await settings.getByRole("tab", { name: "Browser", exact: true }).click();
  await settings.getByRole("textbox", { name: "Startup page" }).fill(fixture.origin);
  await settings.getByRole("combobox", { name: "Search engine" }).click();
  await shell.getByRole("option", { name: "DuckDuckGo", exact: true }).click();
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await shell.getByText("Browser settings saved", { exact: true }).waitFor();
  assert.equal(await shell.locator('link[rel="icon"]').getAttribute("href"), "/icons/autonomics.svg");
  await shell.evaluate(async () => {
    const icon = new Image();
    icon.src = document.querySelector('link[rel="icon"]').href;
    await icon.decode();
  });
  const manifest = JSON.parse(await readFile(new URL("../dist/.vite/manifest.json", import.meta.url), "utf8"));
  const initialResources = await shell.evaluate(() =>
    performance.getEntriesByType("resource").map(entry => new URL(entry.name).pathname));
  assert.ok(initialResources.includes(`/${manifest["index.html"].file}`));
  for (const source of [
    "src/components/editor/monaco-text-editor.tsx",
    "src/features/reader/embedded-pdf-reader.tsx",
    "src/features/reader/pdf-reader.ts",
    "src/features/wiki/excalidraw-cell.tsx",
  ]) {
    assert.ok(manifest[source]?.isDynamicEntry, `${source} has an on-demand entry`);
    assert.ok(!initialResources.includes(`/${manifest[source].file}`), `${source} stays out of startup`);
  }
  await shell.evaluate(origin => {
    for (const [label, path, target] of [
      ["Open fixture in new tab", "/second", "_blank"],
      ["Open fixture in same tab", "/", "_self"],
    ]) {
      const link = document.createElement("a");
      link.textContent = label;
      link.href = origin + path;
      link.target = target;
      document.body.prepend(link);
    }
  }, fixture.origin);
  const browserRegion = shell.locator('section[aria-label="Browser"]');
  const activeTabId = () => browserRegion.getAttribute("data-browser-tab-id");
  async function expectNativeView(visible) {
    // The renderer synchronizes native view bounds on the next animation frame.
    await app.evaluate(async ({ BrowserWindow }, expected) => {
      const win = BrowserWindow.getAllWindows()[0];
      const deadline = Date.now() + 3000;
      while (win.contentView.children.some(view => view.getVisible()) !== expected) {
        if (Date.now() >= deadline) throw new Error(`Expected native browser visibility: ${expected}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }, visible);
  }

  function toolsMenu(pane) {
    return pane.page().getByRole("menu", { name: "Browser tools", exact: true });
  }
  async function openBrowserTools(pane = browserRegion) {
    const toggle = pane.getByRole("button", { name: "Browser tools", exact: true });
    await toggle.click();
    await toolsMenu(pane).waitFor();
    await pane.locator("canvas").waitFor({ state: "visible" });
  }
  async function useTool(name, pane = browserRegion) {
    await openBrowserTools(pane);
    await toolsMenu(pane).getByRole("menuitem", { name, exact: true }).click();
    await toolsMenu(pane).waitFor({ state: "detached" });
  }

  await shell.getByRole("link", { name: "Open fixture in new tab" }).click();
  await browserRegion.getByLabel("Second fixture").waitFor();
  const secondTab = shell.getByRole("tab", { name: "Second fixture", exact: true });
  await secondTab.waitFor();
  await secondTab.locator('img[src^="data:image/svg+xml,"]').waitFor();
  await shell.getByRole("link", { name: "Open fixture in same tab" }).click();
  await shell.getByRole("link", { name: /Open fixture in/ }).evaluateAll(links => links.forEach(link => link.remove()));
  await browserRegion.getByLabel("First fixture").waitFor();
  const firstTab = shell.getByRole("tab", { name: "First fixture", exact: true });
  await firstTab.waitFor();
  await firstTab.locator('img[src^="data:image/svg+xml;base64,"]').waitFor();
  await secondTab.waitFor();
  assert.equal(new URL(shell.url()).origin, gateway.origin);

  const library = browserRegion.getByRole("button", { name: "Save to library" });
  const closeLibrary = browserRegion.getByRole("button", { name: "Close library panel" });
  await library.click();
  await browserRegion.getByLabel("Page or resource").selectOption(fixture.origin + "/second");
  await browserRegion.getByRole("button", { name: "Create record", exact: true }).last().click();
  await browserRegion.getByText("Saved “Next”").waitFor();
  assert.equal(records[0].extra_fields.url, fixture.origin + "/second");
  assert.deepEqual(records[0].identifiers, []);
  await closeLibrary.click();
  await library.click();
  await browserRegion.getByRole("button", { name: "Existing record" }).click();
  await browserRegion.getByLabel("Select a record").selectOption("saved");
  await browserRegion.getByRole("combobox", { name: "PDF", exact: true }).selectOption(fixture.origin + "/second");
  await browserRegion.getByRole("button", { name: "Attach PDF" }).click();
  const libraryError = shell.locator('[data-sonner-toast][data-type="error"]');
  await libraryError.getByText(/Invalid PDF/).waitFor();
  assert.equal(await browserRegion.getByText(/Invalid PDF/).count(), 0);
  await libraryError.locator("[data-close-button]").click();
  assert.equal(uploads.length, 0);
  await browserRegion.getByRole("combobox", { name: "PDF", exact: true }).selectOption(fixture.origin + "/sample.pdf");
  await browserRegion.getByRole("button", { name: "Attach PDF" }).click();
  await browserRegion.getByText("PDF attached to “Saved paper”").waitFor();
  assert.equal(uploads[0].get("preferred"), "false");
  assert.deepEqual(Buffer.from(await uploads[0].get("file").arrayBuffer()), samplePdf);
  await closeLibrary.click();

  await library.click();
  await browserRegion.getByRole("combobox", { name: "PDF", exact: true }).selectOption(fixture.origin + "/sample.pdf");
  failUpload = true;
  await browserRegion.getByRole("button", { name: "Create record with PDF" }).click();
  await libraryError.getByText(/Test upload interrupted/).waitFor();
  await libraryError.locator("[data-close-button]").click();
  assert.equal(records[1].extra_fields.url, fixture.origin + "/");
  assert.deepEqual(records[1].identifiers, [{ kind: "doi", value: "10.1234/example" }]);
  failUpload = false;
  await browserRegion.getByRole("button", { name: "Attach PDF" }).click();
  await browserRegion.getByText("PDF attached to “First fixture”").waitFor();
  assert.equal(records.length, 2);
  await closeLibrary.click();

  const locationField = browserRegion.getByRole("textbox", { name: "Address" });
  const fixtureHost = new URL(fixture.origin).host;
  assert.equal(await locationField.inputValue(), fixtureHost);
  await locationField.click();
  assert.equal(await locationField.inputValue(), fixture.origin + "/");
  assert.equal(await locationField.evaluate(el => el.selectionEnd - el.selectionStart), fixture.origin.length + 1);
  await locationField.fill("unfinished search");
  await locationField.press("Escape");
  assert.equal(await locationField.inputValue(), fixtureHost);
  await app.evaluate(({ BrowserWindow }) => {
    const page = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents;
    page.focus();
    page.sendInputEvent({ type: "keyDown", keyCode: "L", modifiers: [process.platform === "darwin" ? "meta" : "control"] });
  });
  await shell.waitForFunction(url => document.activeElement?.value === url, fixture.origin + "/");
  await locationField.press("Escape");

  const expectBrowserTheme = async (mode) => {
    await app.evaluate(async ({ BrowserWindow, nativeTheme }, expected) => {
      const contents = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible())?.webContents;
      if (!contents) throw new Error("No visible browser WebContentsView");
      const deadline = Date.now() + 5000;
      let dark;
      while (Date.now() < deadline) {
        dark = await contents.executeJavaScript('matchMedia("(prefers-color-scheme: dark)").matches');
        if (nativeTheme.themeSource === expected && dark === nativeTheme.shouldUseDarkColors) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error(`Browser theme did not synchronize to ${expected} (source: ${nativeTheme.themeSource}, native dark: ${nativeTheme.shouldUseDarkColors}, guest dark: ${dark})`);
    }, mode);
  };
  await expectBrowserTheme("dark");
  await shell.getByRole("button", { name: /Color theme: Dark theme/ }).click();
  await expectBrowserTheme("system");
  await shell.getByRole("button", { name: /Color theme: Follow system/ }).click();
  await expectBrowserTheme("light");

  for (const [trigger, popup] of [
    [shell.locator("footer [data-selection-tray-drop]"), shell.getByTestId("context-tray-popover")],
    [shell.getByTestId("resource-monitor-trigger"), shell.getByTestId("resource-monitor-popover")],
  ]) {
    await trigger.click();
    await popup.waitFor();
    await expectNativeView(false);
    await browserRegion.locator("canvas").waitFor({ state: "visible" });
    await shell.keyboard.press("Escape");
    await popup.waitFor({ state: "detached" });
    await expectNativeView(true);
  }

  const annotatePage = browserRegion.getByRole("button", { name: "Annotate current page" });
  const pageShot = shell.getByTestId("browser-markup");
  const backToPage = pageShot.getByRole("button", { name: "Back to page" });
  await annotatePage.click();
  await pageShot.getByTestId("image-markup-canvas").click({ position: { x: 78, y: 42 } });
  await pageShot.getByRole("textbox", { name: "Write a note" }).fill("Move heading");
  await shell.keyboard.press("Enter");
  await pageShot.getByRole("button", { name: "Note 1 · Move heading" }).waitFor();
  await expectNativeView(false);
  await backToPage.click();
  await browserRegion.getByLabel("First fixture").waitFor();
  await secondTab.click();
  await browserRegion.getByLabel("Second fixture").waitFor();
  await annotatePage.waitFor();
  await firstTab.click();
  await browserRegion.getByRole("button", { name: "Resume snapshot markup" }).click();
  await pageShot.getByRole("button", { name: "Note 1 · Move heading" }).waitFor();
  await pageShot.getByRole("button", { name: "Remove note 1" }).click();
  await backToPage.click();
  await annotatePage.waitFor();
  await expectBrowserTheme("light");

  // Multi-tab flows inside web pages: target="_blank", window.open, background tab, context-menu "Open link in new tab", and toolbar "+"
  await app.evaluate(async ({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents;
    await contents.executeJavaScript('document.querySelector("#blank").click()');
  });
  await browserRegion.getByLabel("Third fixture").waitFor();
  const thirdTab = shell.getByRole("tab", { name: "Third fixture", exact: true });
  await thirdTab.waitFor();
  assert.equal(await thirdTab.locator("img").count(), 0);
  // Source tab ("First fixture") remains open; switch back to it.
  await shell.getByRole("tab", { name: "First fixture", exact: true }).click();
  await browserRegion.getByLabel("First fixture").waitFor();

  // window.open() opens a new foreground tab
  await app.evaluate(async ({ BrowserWindow }, target) => {
    const contents = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents;
    await contents.executeJavaScript(`window.open(${JSON.stringify(target)}, "_blank")`);
  }, fixture.origin + "/fourth");
  await browserRegion.getByLabel("Fourth fixture").waitFor();
  await shell.getByRole("tab", { name: "Fourth fixture", exact: true }).waitFor();
  await shell.getByRole("tab", { name: "First fixture", exact: true }).click();
  await browserRegion.getByLabel("First fixture").waitFor();

  // Middle-click / Ctrl+click opens a background tab without leaving the active tab
  await app.evaluate(async ({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents;
    const point = await contents.executeJavaScript(`(() => {
      const rect = document.querySelector("#bg").getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()`);
    contents.sendInputEvent({ type: "mouseDown", x: point.x, y: point.y, button: "middle", clickCount: 1 });
    contents.sendInputEvent({ type: "mouseUp", x: point.x, y: point.y, button: "middle", clickCount: 1 });
  });
  const fifthTab = shell.getByRole("tab", { name: "Fifth fixture", exact: true });
  await fifthTab.waitFor();
  // Active tab is still First fixture
  assert.equal(await shell.getByRole("tab", { name: "First fixture", exact: true }).getAttribute("aria-selected"), "true");
  await fifthTab.click();
  await browserRegion.getByLabel("Fifth fixture").waitFor();

  // Right-click link -> "Open link in new tab"
  await app.evaluate(async ({ BrowserWindow, Menu }, linkUrl) => {
    const contents = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents;
    const popup = Menu.prototype.popup;
    let openInNewTab;
    Menu.prototype.popup = function () {
      openInNewTab = this.items.find(item => /Open link in new tab|在新标签页中打开链接/.test(item.label));
    };
    try {
      contents.emit("context-menu", {}, { linkURL: linkUrl, selectionText: "", isEditable: false, x: 20, y: 20 });
    } finally {
      Menu.prototype.popup = popup;
    }
    if (!openInNewTab) throw new Error("Missing 'Open link in new tab' context menu item");
    await openInNewTab.click();
  }, fixture.origin + "/sixth");
  await browserRegion.getByLabel("Sixth fixture").waitFor();
  await shell.getByRole("tab", { name: "Sixth fixture", exact: true }).waitFor();

  // Tab strip "+" button opens a new browser tab with the configured startup page
  const tabsBeforePlus = await shell.getByRole("tab", { name: "First fixture", exact: true }).count();
  await shell.getByRole("button", { name: "New browser tab", exact: true }).click();
  await browserRegion.getByLabel("First fixture").waitFor();
  assert.equal(await shell.getByRole("tab", { name: "First fixture", exact: true }).count(), tabsBeforePlus + 1);

  // Split view displays two browser tabs side by side simultaneously
  await shell.keyboard.press("Control+Shift+P");
  await shell.getByRole("option", { name: /Split editor|拆分编辑器/ }).click();
  const mainBrowser = shell.locator('[data-editor-group="main"] section[aria-label="Browser"]');
  const secondaryBrowser = shell.locator('[data-editor-group="secondary"] section[aria-label="Browser"]');
  await mainBrowser.waitFor();
  await secondaryBrowser.waitFor();
  assert.notEqual(
    await mainBrowser.getAttribute("data-browser-tab-id"),
    await secondaryBrowser.getAttribute("data-browser-tab-id"),
  );
  for (const pane of [mainBrowser, secondaryBrowser]) {
    assert.ok(await pane.locator("form").first().evaluate(form => form.scrollWidth <= form.clientWidth));
  }
  await openBrowserTools(secondaryBrowser);
  assert.equal(await mainBrowser.locator("canvas").count(), 0);
  await secondaryBrowser.locator("canvas").click({ position: { x: 12, y: 24 } });
  await toolsMenu(secondaryBrowser).waitFor({ state: "detached" });
  const mainBox = await mainBrowser.boundingBox();
  const secondaryBox = await secondaryBrowser.boundingBox();
  assert.ok(mainBox && secondaryBox && mainBox.width > 0 && secondaryBox.width > 0);
  assert.ok(mainBox.x + mainBox.width <= secondaryBox.x + 1);
  await app.evaluate(async ({ BrowserWindow }, rightPaneX) => {
    const win = BrowserWindow.getAllWindows()[0];
    const [clientWidth] = win.getContentSize();
    if (rightPaneX >= clientWidth) return;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const visible = win.contentView.children.filter(view => view.getVisible());
      if (visible.length === 2) {
        const [a, b] = visible.map(view => view.getBounds()).sort((left, right) => left.x - right.x);
        if (a.width > 0 && b.width > 0 && a.x + a.width <= b.x) return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const snapshot = win.contentView.children.map(view => ({
      visible: view.getVisible(),
      bounds: view.getBounds(),
      url: view.webContents.getURL(),
      title: view.webContents.getTitle(),
    }));
    throw new Error(`Expected two side-by-side visible browser views in split layout: ${JSON.stringify(snapshot)}`);
  }, Math.ceil(secondaryBox.x));
  await shell.locator('[data-editor-group="secondary"]').getByRole("tab", { name: "First fixture", exact: true }).locator("button").click();

  // Clean up extra tabs before testing reload/stop, selection, and agent sharing
  for (const name of ["Sixth fixture", "Fifth fixture", "Fourth fixture", "Third fixture"]) {
    await shell.getByRole("tab", { name, exact: true }).locator("button").click();
  }
  await shell.getByRole("tab", { name: "First fixture", exact: true }).click();
  await browserRegion.getByLabel("First fixture").waitFor();

  await app.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents;
    contents.focus();
    contents.sendInputEvent({
      type: "keyDown", keyCode: "F", modifiers: [process.platform === "darwin" ? "meta" : "control"],
    });
  });
  assert.equal(await toolsMenu(browserRegion).count(), 0);
  assert.equal(await shell.getByRole("menuitem", { name: "Hard reload", exact: true }).count(), 0);
  const find = browserRegion.getByRole("searchbox", { name: "Find in page" });
  await find.fill("needle");
  await browserRegion.getByText("1 of 2", { exact: true }).waitFor();
  await find.press("Enter");
  await browserRegion.getByText("2 of 2", { exact: true }).waitFor();
  await browserRegion.getByRole("button", { name: "Previous match" }).click();
  await browserRegion.getByText("1 of 2", { exact: true }).waitFor();
  await find.fill("absent from this page");
  await browserRegion.getByText("0 of 0", { exact: true }).waitFor();
  await find.press("Escape");
  await find.waitFor({ state: "detached" });
  const pageBounds = await browserRegion.getByLabel("First fixture").boundingBox();
  await openBrowserTools();
  assert.deepEqual(await browserRegion.getByLabel("First fixture").boundingBox(), pageBounds);
  await expectNativeView(false);
  await shell.keyboard.press("Escape");
  await toolsMenu(browserRegion).waitFor({ state: "detached" });
  await useTool("Find in page");
  await find.fill("needle");
  await browserRegion.getByText("1 of 2", { exact: true }).waitFor();
  await secondTab.click();
  await browserRegion.getByLabel("Second fixture").waitFor();
  await useTool("Find in page");
  await find.fill("needle");
  await browserRegion.getByText("0 of 0", { exact: true }).waitFor();
  await firstTab.click();
  await browserRegion.getByLabel("First fixture").waitFor();
  await find.waitFor({ state: "detached" });

  await useTool("Zoom in");
  const guestZoom = () => app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents.getZoomFactor());
  assert.equal(await guestZoom(), 1.1);
  await secondTab.click();
  await openBrowserTools();
  await toolsMenu(browserRegion).getByRole("menuitem", { name: "Reset zoom (100%)" }).waitFor();
  await firstTab.click();
  await useTool("Reset zoom (110%)");
  await useTool("Zoom out");
  await useTool("Reset zoom (90%)");
  assert.equal(await guestZoom(), 1);

  const reload = shell.getByRole("button", { name: "Reload", exact: true });
  const previousHardReloads = hardReloadRequests;
  await useTool("Hard reload");
  await shell.waitForFunction(() => document.querySelector('button[aria-label="Reload"]')?.disabled === false);
  assert.equal(hardReloadRequests, previousHardReloads + 1);

  const reloadBounds = await reload.boundingBox();
  const address = shell.getByRole("textbox", { name: "Address" });
  await address.fill(fixture.origin + "/slow");
  await address.press("Enter");
  const stop = shell.getByRole("button", { name: "Stop loading", exact: true });
  await stop.waitFor();
  assert.deepEqual(await stop.boundingBox(), reloadBounds);
  const spinner = stop.locator("svg.animate-spin");
  await spinner.waitFor();
  const initialTransform = await spinner.evaluate(el => {
    const cs = getComputedStyle(el);
    if (cs.animationName !== "spin") throw new Error(`Expected spin animation, got ${cs.animationName}`);
    return cs.transform;
  });
  await new Promise(resolve => setTimeout(resolve, 150));
  const rotatedTransform = await spinner.evaluate(el => getComputedStyle(el).transform);
  assert.notEqual(rotatedTransform, initialTransform);
  await stop.click();
  await reload.waitFor();
  await browserRegion.getByLabel("First fixture").waitFor();
  assert.deepEqual(await shell.locator('section[aria-label="Browser"] [role="alert"]').allTextContents(), []);

  async function interactWithPicker(action) {
    return app.evaluate(async ({ BrowserWindow }, action) => {
      const page = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents;
      const deadline = Date.now() + 5000;
      while (!(await page.executeJavaScript("Boolean(document.querySelector(':popover-open'))"))) {
        if (Date.now() >= deadline) throw new Error("Element picker overlay did not open");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      if (action === "cancel") {
        page.focus();
        page.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
        return;
      }
      const selector = action === "protected" ? "#secret" : "#next";
      const point = await page.executeJavaScript(`(() => {
        const { x, y, width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { x: x + width / 2, y: y + height / 2 };
      })()`);
      const zoom = page.getZoomFactor();
      const coordinates = { x: Math.round(point.x * zoom), y: Math.round(point.y * zoom) };
      page.sendInputEvent({ type: "mouseMove", ...coordinates });
      page.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...coordinates });
      page.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...coordinates });
    }, action);
  }

  await useTool("Annotate page element");
  await browserRegion.getByRole("status").waitFor();
  await browserRegion.getByRole("button", { name: "Ask Autonomics", pressed: true }).click();
  await browserRegion.getByRole("status").waitFor({ state: "detached" });
  await browserRegion.getByRole("button", { name: "Ask Autonomics" }).click();
  await browserRegion.getByRole("status").waitFor();
  await interactWithPicker("annotate");
  await pageShot.getByText("#next", { exact: true }).waitFor();
  await pageShot.getByRole("textbox", { name: "Write a note" }).fill("Check link");
  await shell.keyboard.press("Enter");
  const pickedBox = await pageShot.getByRole("button", { name: "Note 1 · Check link" }).boundingBox();
  assert.ok(pickedBox.width > 0 && pickedBox.height > 0);
  await pageShot.getByRole("button", { name: "Remove note 1" }).click();
  await backToPage.click();

  const sharedTabId = await activeTabId();
  await shell.evaluate(([id, recipient]) => window.autonomicsBrowser.command(id, "share", recipient), [sharedTabId, agent]);

  const descriptor = join(stateDir, "electron-browser.json");
  const { port, token: bridgeToken } = JSON.parse(await readFile(descriptor, "utf8"));
  const action = (input, caller = agent, bearer = bridgeToken) => fetch(`http://127.0.0.1:${port}/current-page`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    body: JSON.stringify({ agent: caller, input }),
  });
  assert.equal((await action({ action: "read" }, "/root/other")).status, 403);
  assert.equal((await action({ action: "read" }, agent, "incorrect")).status, 403);
  // Protocol v1 is what `autonomics browser` speaks: one envelope per command.
  const v1 = (command, { args, page, expectUrl } = {}, caller = agent, headers = {}) => fetch(`http://127.0.0.1:${port}/v1/command`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bridgeToken}`, "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ agent: caller, command, args, page, expectUrl }),
  }).then(async response => ({ status: response.status, ...await response.json() }));
  const statusEnv = await v1("status");
  assert.equal(statusEnv.status, 200);
  assert.equal(statusEnv.ok, true);
  assert.equal(statusEnv.result.protocol, 1);
  assert.equal(statusEnv.result.agent, agent);
  assert.equal(statusEnv.result.granted, true);
  assert.equal(statusEnv.result.mayCreate, false);
  assert.ok(statusEnv.result.commands.includes("click") && statusEnv.result.commands.includes("goto"));
  assert.deepEqual(statusEnv.result.tabs, [
    { page: sharedTabId, url: fixture.origin + "/", title: "First fixture", loading: false, active: true, owned: false },
  ]);
  assert.deepEqual((await v1("tab current")).result.tabs, (await v1("tab list")).result.tabs);
  assert.equal((await v1("read", {}, "/root/other")).error.code, "browser_not_shared");
  assert.equal((await v1("read", { page: "not-a-shared-tab" })).error.code, "browser_tab_not_found");
  assert.equal((await v1("read", { page: sharedTabId })).ok, true);
  assert.equal((await v1("eval", { args: { code: "1" } })).error.code, "invalid_argument");
  assert.equal((await v1("click", { args: { ref: "e999" } })).error.code, "browser_stale_ref");
  assert.equal((await v1("read", { args: { page: "x" } })).error.code, "invalid_argument");
  assert.equal((await v1("snapshot", { args: { interactive: "yes" } })).error.code, "invalid_argument");
  assert.equal((await v1("read", {}, agent, { Origin: fixture.origin })).status, 403);
  assert.equal((await v1("read", {}, agent, { Authorization: "Bearer incorrect" })).status, 403);
  const pageText = await v1("read");
  assert.equal(pageText.ok, true, JSON.stringify(pageText));
  assert.match(pageText.result.text, /Visible fixture text/);
  assert.doesNotMatch(JSON.stringify(pageText), /fixture-credential|••/);
  assert.equal((await v1("read", { expectUrl: "other.example" })).error.code, "browser_url_mismatch");
  assert.equal((await v1("read", { expectUrl: fixture.origin + "/" })).ok, true);
  const interactive = await v1("snapshot", { args: { interactive: true } });
  assert.equal(interactive.ok, true, JSON.stringify(interactive));
  assert.ok(interactive.result.nodes.length > 0 && interactive.result.nodes.every(node => node.ref && node.parent === undefined),
    JSON.stringify(interactive.result.nodes));
  assert.doesNotMatch(JSON.stringify(interactive), /fixture-credential|••/);
  const fullTree = await v1("snapshot");
  assert.ok(fullTree.result.nodes.length > interactive.result.nodes.length);
  assert.ok(fullTree.result.nodes.some(node => node.role === "StaticText" && node.name.includes("Visible fixture text")));
  const v1NoteRef = fullTree.result.nodes.find(node => node.role === "textbox" && node.name === "Shared note")?.ref;
  assert.ok(v1NoteRef, JSON.stringify(fullTree.result.nodes));
  // A recent guest shortcut can still be within the user typing protection window.
  const fillNote = () => v1("fill", { args: { ref: `@${v1NoteRef}`, value: "Filled via v1" } });
  const deadline = Date.now() + 2500;
  let v1Filled = await fillNote();
  while (v1Filled.error?.code === "browser_user_busy" && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
    v1Filled = await fillNote();
  }
  assert.equal(v1Filled.ok, true, JSON.stringify(v1Filled));
  assert.equal(v1Filled.effects.page, "changed");
  assert.equal((await v1("scroll", { args: { direction: "down", amount: 120 } })).ok, true);
  const v1Nav = await v1("goto", { args: { url: fixture.origin + "/second" } });
  assert.equal(v1Nav.ok, true, JSON.stringify(v1Nav));
  assert.equal(v1Nav.effects.url, fixture.origin + "/second");
  assert.equal(v1Nav.effects.title, "Second fixture");
  assert.equal(v1Nav.effects.page, "changed");
  assert.equal((await v1("click", { args: { ref: v1NoteRef } })).error.code, "browser_stale_ref");
  const v1Back = await v1("back");
  assert.equal(v1Back.ok, true, JSON.stringify(v1Back));
  assert.equal(v1Back.result.url, fixture.origin + "/");
  await browserRegion.getByLabel("First fixture").waitFor();

  // M2 real-Chromium checks: isTrusted click, occlusion, select/check/type/press,
  // alert/prompt dialogs, console capture, wait, and hidden-tab screenshot.
  assert.equal((await v1("goto", { args: { url: fixture.origin + "/m2" } })).ok, true);
  const m2Snap = await v1("snapshot", { args: { interactive: true } });
  assert.equal(m2Snap.ok, true, JSON.stringify(m2Snap));
  const m2Ref = name => m2Snap.result.nodes.find(node => node.name === name)?.ref;
  assert.equal((await v1("click", { args: { ref: `@${m2Ref("Trusted")}` } })).ok, true);
  assert.equal(await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].contentView.children.find(v => v.getVisible()).webContents.executeJavaScript("document.querySelector('#trusted-btn').dataset.trusted")), "true");
  const occRes = await v1("click", { args: { ref: m2Ref("Hidden Behind") } });
  assert.equal(occRes.error.code, "browser_element_not_interactable", JSON.stringify(occRes));
  assert.match(occRes.error.message, /#blocker/);
  assert.equal((await v1("fill", { args: { ref: m2Ref("Controlled input"), value: "alpha" } })).ok, true);
  assert.equal((await v1("type", { args: { input: "-beta" } })).ok, true);
  assert.equal(await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].contentView.children.find(v => v.getVisible()).webContents.executeJavaScript("document.querySelector('#ctrl-input').value")), "alpha-beta");
  assert.equal((await v1("select", { args: { ref: m2Ref("Favorite color"), value: "blue" } })).ok, true);
  assert.equal((await v1("check", { args: { ref: m2Ref("Agree box") } })).ok, true);
  assert.equal((await v1("uncheck", { args: { ref: m2Ref("Agree box") } })).ok, true);
  assert.equal((await v1("hover", { args: { ref: m2Ref("Trusted") } })).ok, true);
  assert.equal((await v1("focus", { args: { ref: m2Ref("Controlled input") } })).ok, true);
  const errClick = await v1("click", { args: { ref: m2Ref("Log Error") } });
  assert.equal(errClick.ok, true);
  assert.ok(errClick.effects.consoleErrors?.some(msg => msg.includes("m2 boom")), JSON.stringify(errClick.effects));
  const conRes = await v1("console", { args: { limit: 10 } });
  assert.ok(conRes.result.entries.some(entry => entry.level === "error" && entry.text.includes("m2 boom")));
  // Prevent Playwright's default dialog auto-dismissal from racing with our
  // own bridge's `dialog accept/dismiss` commands on guest WebContentsViews.
  const keepDialogsOpen = page => page.on("dialog", () => {});
  for (const page of app.context().pages()) keepDialogsOpen(page);
  app.context().on("page", keepDialogsOpen);

  const alertClick = await v1("click", { args: { ref: m2Ref("Alert") } });
  assert.equal(alertClick.ok, true, JSON.stringify(alertClick));
  assert.equal(alertClick.effects.dialog?.type, "alert");
  assert.equal(alertClick.effects.dialog?.message, "Hello from M2");
  assert.equal((await v1("read")).error.code, "browser_dialog_open");
  const acceptAlert = await v1("dialog accept");
  assert.equal(acceptAlert.ok, true, JSON.stringify(acceptAlert));
  const confirmClick = await v1("click", { args: { ref: m2Ref("Confirm") } });
  assert.equal(confirmClick.effects.dialog?.type, "confirm", JSON.stringify(confirmClick));
  const acceptConfirm = await v1("dialog accept");
  assert.equal(acceptConfirm.ok, true, JSON.stringify(acceptConfirm));
  assert.equal(await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].contentView.children.find(v => v.getVisible()).webContents.executeJavaScript("document.querySelector('#dialog-out').textContent")), "true");
  const confirmDismissClick = await v1("click", { args: { ref: m2Ref("Confirm") } });
  assert.equal(confirmDismissClick.effects.dialog?.type, "confirm", JSON.stringify(confirmDismissClick));
  assert.equal((await v1("dialog dismiss")).ok, true);
  assert.equal(await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].contentView.children.find(v => v.getVisible()).webContents.executeJavaScript("document.querySelector('#dialog-out').textContent")), "false");
  assert.equal((await v1("click", { args: { ref: m2Ref("Delay") } })).ok, true);
  assert.equal((await v1("wait", { args: { text: "Ready now", selector: "#delayed" } })).ok, true);

  // Verify screenshot works even when the shared tab is hidden in the background!
  await secondTab.click();
  await browserRegion.getByLabel("Second fixture").waitFor();
  const hiddenShot = await v1("screenshot", { page: sharedTabId });
  assert.equal(hiddenShot.ok, true, JSON.stringify(hiddenShot));
  assert.ok(Buffer.from(hiddenShot.result.dataBase64, "base64").subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
  await shell.getByRole("tab", { name: "M2 fixture", exact: true }).click();
  await browserRegion.getByLabel("M2 fixture").waitFor();
  assert.equal((await v1("back")).ok, true);
  await browserRegion.getByLabel("First fixture").waitFor();

  const snapshot = async () => {
    const response = await action({ action: "snapshot" });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  assert.equal((await action({ action: "snapshot" }, "/root/other")).status, 403);
  const firstSnapshot = await snapshot();
  assert.equal(firstSnapshot.url, fixture.origin + "/");
  assert.equal(firstSnapshot.title, "First fixture");
  assert.ok(firstSnapshot.nodes.some(node => node.role === "StaticText" && node.name.includes("Visible fixture text")));
  assert.doesNotMatch(JSON.stringify(firstSnapshot), /fixture-credential|••/);
  const findReference = (tree, role, name) => {
    const match = tree.nodes.find(node => node.role === role && node.name === name);
    assert.ok(match?.ref, JSON.stringify(tree.nodes));
    return match.ref;
  };
  const firstRef = findReference(firstSnapshot, "button", "Semantic action");
  const current = await snapshot();
  const buttonRef = findReference(current, "button", "Semantic action");
  const noteRef = findReference(current, "textbox", "Shared note");
  const locate = ref => action({ action: "locate", url: current.url, ref });
  assert.equal((await locate(firstRef)).status, 409);
  const located = await locate(buttonRef);
  const location = await located.json();
  assert.equal(located.status, 200, JSON.stringify(location));
  assert.equal(location.tag, "button");
  assert.ok(location.bounds.width > 0 && location.bounds.height > 0);
  assert.equal((await action({ action: "click", url: current.url, ref: buttonRef })).status, 200);
  assert.equal((await action({ action: "type", url: current.url, ref: noteRef, text: "Typed through AX" })).status, 200);
  await app.evaluate(async ({ BrowserWindow }) => {
    const page = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents;
    const verified = await page.executeJavaScript(`(() => {
      const button = document.querySelector("#ax-action");
      const verified = button.dataset.clicked === "yes" && document.querySelector("#note").value === "Typed through AX";
      button.replaceWith(button.cloneNode(true));
      return verified;
    })()`);
    if (!verified) throw new Error("Element reference did not operate on the expected DOM node");
    if (!page.debugger.isAttached()) throw new Error("Persistent agent debugger should remain attached while shared");
  });
  assert.equal((await locate(buttonRef)).status, 409);
  const latest = await snapshot();
  assert.doesNotMatch(JSON.stringify(latest), /Typed through AX/);
  const latestRef = findReference(latest, "button", "Semantic action");
  await app.evaluate(async ({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents;
    const loaded = new Promise(resolve => contents.once("did-finish-load", resolve));
    contents.reload();
    await loaded;
  });
  assert.equal((await locate(latestRef)).status, 409);
  const refAfterReload = findReference(await snapshot(), "link", "Next");
  const read = await (await action({ action: "read" })).json();
  assert.match(read.text, /Visible fixture text/);
  assert.equal(read.elements.find(element => element.tag === "input")?.selector, "#note");
  assert.equal((await action({ action: "type", url: read.url, selector: "#note", text: "Agent wrote this" })).status, 200);
  const guest = await app.evaluate(async ({ BrowserWindow }, backend) => {
    const view = BrowserWindow.getAllWindows()[0].contentView.children.find(child => child.getVisible());
    return {
      visible: view.getVisible(),
      value: await view.webContents.executeJavaScript("document.querySelector('#note').value"),
      appBridge: await view.webContents.executeJavaScript("typeof window.autonomicsBrowser"),
      desktopBridge: await view.webContents.executeJavaScript("typeof window.autonomicsDesktop"),
      gatewayBlocked: await view.webContents.executeJavaScript(
        `fetch(${JSON.stringify(`${backend}/api/v1/state`)}, {mode:'no-cors'}).then(() => false, () => true)`,
      ),
    };
  }, gateway.origin);
  assert.deepEqual(guest, { visible: true, value: "Agent wrote this", appBridge: "undefined", desktopBridge: "undefined", gatewayBlocked: true });

  // Closing an unshared browser tab keeps the shared tab active and shared
  await shell.getByRole("tab", { name: "Second fixture", exact: true }).locator("button").click();
  assert.equal((await action({ action: "read" })).status, 200);

  assert.equal((await action({ action: "click", url: read.url, selector: "#next" })).status, 200);
  await browserRegion.getByLabel("Second fixture").waitFor();
  assert.equal((await locate(refAfterReload)).status, 409);
  assert.equal((await action({ action: "scroll", url: read.url, delta: 200 })).status, 400);
  const destination = join(stateDir, "export.txt");
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, destination);
  assert.equal(await shell.evaluate(() =>
    window.autonomicsDesktop.saveFile("export.txt", new TextEncoder().encode("desktop export"))), destination);
  assert.equal(await readFile(destination, "utf8"), "desktop export");
  await shell.evaluate((id) => window.autonomicsBrowser.command(id, "share", null), sharedTabId);
  assert.equal(await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].contentView.children.find(v => v.getVisible()).webContents.debugger.isAttached()), false,
    "revoking the last grant detaches the persistent debugger");
  assert.equal((await action({ action: "read" })).status, 403);
  assert.equal((await action({ action: "snapshot" })).status, 403);
  // Unsharing revokes access but leaves the descriptor: it names the bridge,
  // which lives as long as the app, not the share.
  assert.equal(JSON.parse(await readFile(descriptor, "utf8")).token, bridgeToken);
  assert.equal((await v1("read")).error.code, "browser_not_shared");
  const acp = "acp:37e0a1c9-1aa5-42d3-910e-43950542890e";
  await shell.evaluate(([id, recipient]) => window.autonomicsBrowser.command(id, "share", recipient), [sharedTabId, acp]);
  assert.equal((await action({ action: "read" })).status, 403);
  const acpRead = await (await action({ action: "read" }, acp)).json();
  assert.equal(acpRead.title, "Second fixture");
  assert.equal((await action({ action: "scroll", url: acpRead.url, delta: 100 }, acp)).status, 200);
  await shell.getByRole("tab", { name: "Second fixture", exact: true }).locator("button").click();
  await shell.getByRole("textbox", { name: "Address" }).waitFor({ state: "detached" });
  assert.equal((await action({ action: "read" })).status, 403);
  assert.equal((await action({ action: "read" }, acp)).status, 403);
  await shell.locator("nav").first().getByRole("button", { name: "Browser", exact: true }).click();
  await browserRegion.getByLabel("First fixture").waitFor();
  // Clicking the sidebar Browser button again always opens another new tab
  const tabsBeforeSidebar = await shell.getByRole("tab", { name: "First fixture", exact: true }).count();
  await shell.locator("nav").first().getByRole("button", { name: "Browser", exact: true }).click();
  await browserRegion.getByLabel("First fixture").waitFor();
  assert.equal(await shell.getByRole("tab", { name: "First fixture", exact: true }).count(), tabsBeforeSidebar + 1);
  await useTool("Browser profiles");
  const profilePanel = browserRegion.getByRole("region", { name: "Browser profiles" });
  const selectProfile = profilePanel.getByRole("combobox", { name: "Current profile" });
  const createProfile = async name => {
    await profilePanel.getByRole("textbox", { name: "New profile name" }).fill(name);
    await profilePanel.getByRole("button", { name: "Create profile", exact: true }).click();
    const option = selectProfile.locator("option").filter({ hasText: name });
    await option.waitFor({ state: "attached" });
    return option.getAttribute("value");
  };
  const workProfile = await createProfile("Work account");
  const otherProfile = await createProfile("Other account");
  async function guestEvaluate(expression, userGesture = false) {
    return app.evaluate(async ({ BrowserWindow }, { expression, userGesture }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const page = win.contentView.children.find(view => view.getVisible())?.webContents;
        if (page?.getTitle() === "First fixture" && !page.isLoadingMainFrame()) return page.executeJavaScript(expression, userGesture);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error("No visible, loaded profile fixture");
    }, { expression, userGesture });
  }
  async function switchProfile(id) {
    await selectProfile.selectOption(id);
    await shell.waitForFunction(expected => document.querySelector('select[aria-label="Current profile"]')?.value === expected, id);
    await browserRegion.getByLabel("First fixture").waitFor();
  }
  const guestStorage = '({ cookie: document.cookie, marker: localStorage.getItem("profile-marker") })';
  await guestEvaluate('localStorage.setItem("profile-marker", "temporary")');
  await switchProfile(workProfile);
  assert.deepEqual(await guestEvaluate(guestStorage), { cookie: "", marker: null });
  await guestEvaluate('document.cookie = "profile=work; Max-Age=86400"; localStorage.setItem("profile-marker", "work")');
  const workTabId = await activeTabId();
  await shell.evaluate(([id, recipient]) => window.autonomicsBrowser.command(id, "share", recipient), [workTabId, agent]);
  const beforeSwitch = JSON.parse(await readFile(descriptor, "utf8"));
  await switchProfile(otherProfile);
  assert.deepEqual(JSON.parse(await readFile(descriptor, "utf8")), beforeSwitch);
  assert.equal((await action({ action: "read" })).status, 403);
  assert.deepEqual(await guestEvaluate(guestStorage), { cookie: "", marker: null });
  await guestEvaluate('document.cookie = "profile=other; Max-Age=86400"; localStorage.setItem("profile-marker", "other")');
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  });
  await profilePanel.getByRole("button", { name: "Clear site data", exact: true }).click();
  await profilePanel.getByRole("button", { name: "Clear site data", exact: true }).waitFor();
  await shell.waitForFunction(() => !document.querySelector('select[aria-label="Current profile"]')?.disabled);
  assert.deepEqual(await guestEvaluate(guestStorage), { cookie: "", marker: null });
  await switchProfile("temporary");
  assert.deepEqual(await guestEvaluate(guestStorage), { cookie: "", marker: "temporary" });
  await switchProfile(workProfile);
  assert.deepEqual(await guestEvaluate(guestStorage), { cookie: "profile=work", marker: "work" });
  const persistedTabId = await activeTabId();

  // Keep the real Chromium transfer and substitute the destination choice for the OS dialog.
  await app.evaluate(({ BrowserWindow }, directory) => {
    const page = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents;
    let count = 0;
    page.session.prependListener("will-download", (_event, item) => {
      const pickSaveLocation = item.setSaveDialogOptions.bind(item);
      item.setSaveDialogOptions = options => {
        if (!options.defaultPath.endsWith("report.txt")) throw new Error("Missing suggested filename");
        pickSaveLocation(options);
        count++;
        item.setSavePath(directory + "/" + (count === 1 ? "report.txt" : `report-${count}.txt`));
      };
    });
  }, stateDir);
  await useTool("Downloads");
  const downloadPanel = browserRegion.getByRole("region", { name: "Downloads" });
  const startDownload = suffix => guestEvaluate(`(() => {
    const link = document.createElement("a");
    link.href = "/download/" + ${JSON.stringify(suffix)};
    link.download = "";
    document.body.append(link);
    link.click();
    link.remove();
  })()`, true);
  for (const [suffix, filename] of [["first", "report.txt"], ["second", "report-2.txt"]]) {
    await startDownload(suffix);
    const row = downloadPanel.getByRole("listitem").filter({ hasText: filename });
    await row.getByText("Completed", { exact: true }).waitFor();
    assert.equal(await readFile(join(stateDir, filename), "utf8"), `/download/${suffix}`);
  }
  await startDownload("slow");
  await downloadPanel.getByRole("button", { name: "Cancel download", exact: true }).click();
  await downloadPanel.getByText("Cancelled", { exact: true }).waitFor();
  const completed = downloadPanel.getByRole("listitem").filter({ hasText: "report-2.txt" });
  await completed.getByRole("button", { name: "Dismiss", exact: true }).click();
  await completed.waitFor({ state: "detached" });
  assert.equal(await readFile(join(stateDir, "report-2.txt"), "utf8"), "/download/second");

  await app.close();
  app = await launchDesktop(1000);
  const restored = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setContentSize(1280, 800);
  });
  await restored.setViewportSize({ width: 1280, height: 800 });
  restored.setDefaultTimeout(15000);
  const restoredBrowser = restored.locator(`section[data-browser-tab-id="${persistedTabId}"]`);
  await restoredBrowser.getByLabel("First fixture").waitFor();
  assert.deepEqual(await guestEvaluate(guestStorage), { cookie: "profile=work", marker: "work" });
  await useTool("Browser profiles", restoredBrowser);
  const restoredProfile = restoredBrowser.getByRole("combobox", { name: "Current profile" });
  await restored.waitForFunction(expected => document.querySelector('select[aria-label="Current profile"]')?.value === expected, workProfile);
  await restoredProfile.selectOption("temporary");
  await restored.waitForFunction(() => document.querySelector('select[aria-label="Current profile"]')?.value === "temporary");
  assert.deepEqual(await guestEvaluate(guestStorage), { cookie: "", marker: null });
  const restoredAddress = restoredBrowser.getByRole("textbox", { name: "Address" });
  await restoredAddress.fill(fixture.origin + "/memory");
  await restoredAddress.press("Enter");
  await restoredBrowser.getByLabel("Memory fixture").waitFor();
  await useTool("Browser profiles", restoredBrowser);

  const visibleGuest = expression => app.evaluate(async ({ BrowserWindow }, script) => {
    const win = BrowserWindow.getAllWindows()[0];
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const page = win.contentView.children.find(view => view.getVisible())?.webContents;
      if (page && !page.isLoadingMainFrame() && page.getURL()) {
        return { id: page.id, value: await page.executeJavaScript(script) };
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error("No visible loaded browser view");
  }, expression);
  const getMetrics = () => visibleGuest('({ width: innerWidth, height: innerHeight, narrow: matchMedia("(max-width: 400px)").matches })');
  await useTool("Viewport simulation", restoredBrowser);
  const viewportControls = restoredBrowser.getByRole("form", { name: "Viewport simulation" });
  await viewportControls.getByRole("spinbutton", { name: "Width" }).fill("360");
  await viewportControls.getByRole("spinbutton", { name: "Height" }).fill("900");
  await viewportControls.getByRole("button", { name: "Apply viewport" }).click();
  await viewportControls.getByText("360 × 900 px").waitFor();
  assert.deepEqual((await getMetrics()).value, { width: 360, height: 900, narrow: true });
  await useTool("Zoom in", restoredBrowser);
  assert.deepEqual((await getMetrics()).value, { width: 360, height: 900, narrow: true });
  await useTool("Reset zoom (110%)", restoredBrowser);
  assert.equal(await guestZoom(), 1);
  await viewportControls.getByRole("button", { name: "Reset viewport" }).click();
  await viewportControls.getByText("360 × 900 px").waitFor({ state: "hidden" });
  assert.ok((await getMetrics()).value.width > 400);
  await viewportControls.getByRole("button", { name: "Apply viewport" }).click();
  await viewportControls.getByText("360 × 900 px").waitFor();

  const memoryGuest = await visibleGuest('document.cookie = "memory=kept"; localStorage.setItem("memory", "kept"); true');
  const editorTab = tabId => {
    const editorId = `browser:${JSON.stringify({ tabId })}`;
    return restored.locator(`[role="tab"][data-context-tab-id=${JSON.stringify(editorId)}]`);
  };
  const memoryTab = editorTab(persistedTabId);
  await restored.evaluate(([id, recipient]) => window.autonomicsBrowser.command(id, "share", recipient), [persistedTabId, agent]);
  const memoryEndpoint = JSON.parse(await readFile(descriptor, "utf8"));
  const snapshotDuringEmulation = await fetch(`http://127.0.0.1:${memoryEndpoint.port}/current-page`, {
    method: "POST",
    headers: { Authorization: `Bearer ${memoryEndpoint.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ agent, input: { action: "snapshot" } }),
  });
  assert.equal(snapshotDuringEmulation.status, 200, await snapshotDuringEmulation.text());
  assert.deepEqual((await getMetrics()).value, { width: 360, height: 900, narrow: true });
  await restored.getByRole("button", { name: "New browser tab", exact: true }).click();
  await restoredBrowser.waitFor({ state: "detached" });
  const foregroundBrowser = restored.locator('section[aria-label="Browser"]');
  await foregroundBrowser.getByLabel("First fixture").waitFor();
  await foregroundBrowser.getByRole("button", { name: "Reload", exact: true }).waitFor();
  const foregroundId = await foregroundBrowser.getAttribute("data-browser-tab-id");
  const foregroundState = await restored.evaluate(([id, url]) =>
    window.autonomicsBrowser.command(id, "go", url), [foregroundId, fixture.origin + "/memory-other"]);
  assert.equal(foregroundState.title, "Memory foreground", JSON.stringify(foregroundState));
  await foregroundBrowser.getByLabel("Memory foreground").waitFor();
  const foreground = editorTab(foregroundId);
  const awaitDiscard = (id, timeout) => app.evaluate(async ({ webContents }, { id, timeout }) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (!webContents.fromId(id)) return true;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return !webContents.fromId(id);
  }, { id, timeout });
  assert.equal(await awaitDiscard(memoryGuest.id, 1400), false, "shared tab stays alive");
  await restored.evaluate(id => window.autonomicsBrowser.command(id, "share", null), persistedTabId);
  assert.equal(await awaitDiscard(memoryGuest.id, 6000), true, "idle tab releases its native web contents");

  await memoryTab.click();
  await restoredBrowser.getByLabel("Memory fixture").waitFor();
  await restoredBrowser.getByRole("button", { name: "Reload", exact: true }).waitFor();
  assert.notEqual((await getMetrics()).id, memoryGuest.id);
  assert.deepEqual((await getMetrics()).value, { width: 360, height: 900, narrow: true });
  const retained = await visibleGuest('({ cookie: document.cookie, marker: localStorage.getItem("memory") })');
  assert.deepEqual(retained.value, { cookie: "memory=kept", marker: "kept" });
  assert.equal(await restoredBrowser.getByRole("button", { name: "Back", exact: true }).isEnabled(), true);
  await visibleGuest('document.querySelector("#draft").value = "unsaved"; true');
  await foreground.click();
  assert.equal(await awaitDiscard(retained.id, 1400), false, "dirty form stays alive");
  await memoryTab.click();
  await restoredBrowser.getByLabel("Memory fixture").waitFor();
  assert.equal((await visibleGuest('document.querySelector("#draft").value')).value, "unsaved");

  // Built-in Chromium PDF viewer: direct PDF, embedded PDF, same-origin blob PDF, PDF download, and blocked untrusted extension iframe
  const waitForPdfViewer = () => app.evaluate(async ({ BrowserWindow }) => {
    const viewerUrl = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html";
    const win = BrowserWindow.getAllWindows()[0];
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const page = win.contentView.children.find(view => view.getVisible())?.webContents;
      const viewerFrame = page?.mainFrame?.framesInSubtree?.find(frame => frame.url === viewerUrl);
      if (viewerFrame) {
        const state = await viewerFrame.executeJavaScript(`(() => {
          const viewer = document.querySelector("pdf-viewer");
          const toolbar = viewer?.shadowRoot?.querySelector("viewer-toolbar");
          const pageSelector = toolbar?.shadowRoot?.querySelector("viewer-page-selector");
          return {
            loadState: viewer?.loadState_ ?? null,
            numPages: pageSelector?.docLength ?? 0,
            docTitle: toolbar?.docTitle ?? "",
          };
        })()`).catch(() => null);
        if (state?.loadState === "success" && state.numPages === 1) return state;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Built-in PDF viewer did not finish loading the PDF document");
  });
  await foreground.click();
  await foregroundBrowser.getByLabel("Memory foreground").waitFor();
  const foregroundAddress = foregroundBrowser.getByRole("textbox", { name: "Address" });
  await foregroundAddress.fill(fixture.origin + "/sample.pdf?token=signed#page=1");
  await foregroundAddress.press("Enter");
  const directPdf = await waitForPdfViewer();
  assert.equal(directPdf.docTitle, "sample.pdf");

  await foregroundBrowser.getByRole("button", { name: "Save to library" }).click();
  await foregroundBrowser.getByRole("button", { name: "Create record with PDF" }).click();
  await foregroundBrowser.getByText(/PDF attached to/).waitFor();
  assert.deepEqual(Buffer.from(await uploads.at(-1).get("file").arrayBuffer()), samplePdf);
  await foregroundBrowser.getByRole("button", { name: "Close library panel" }).click();

  // Trigger the PDF viewer's Save button and verify the download completes without a manual gesture flag.
  await app.evaluate(({ BrowserWindow }, directory) => {
    const page = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents;
    page.session.prependOnceListener("will-download", (_event, item) => {
      const pickSaveLocation = item.setSaveDialogOptions.bind(item);
      item.setSaveDialogOptions = options => {
        pickSaveLocation(options);
        item.setSavePath(directory + "/saved-sample.pdf");
      };
    });
  }, stateDir);
  await useTool("Downloads", foregroundBrowser);
  const pdfDownloads = foregroundBrowser.getByRole("region", { name: "Downloads" });
  await app.evaluate(async ({ BrowserWindow }) => {
    const viewerUrl = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html";
    const page = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents;
    const viewerFrame = page.mainFrame.framesInSubtree.find(frame => frame.url === viewerUrl);
    await viewerFrame.executeJavaScript(`(() => {
      const viewer = document.querySelector("pdf-viewer");
      const toolbar = viewer?.shadowRoot?.querySelector("viewer-toolbar");
      const controls = toolbar?.shadowRoot?.querySelector("viewer-download-controls");
      controls?.shadowRoot?.querySelector("#save")?.click();
    })()`, true);
  });
  const savedPdfRow = pdfDownloads.getByRole("listitem").filter({ hasText: "saved-sample.pdf" });
  await savedPdfRow.getByText("Completed", { exact: true }).waitFor();
  assert.deepEqual(await readFile(join(stateDir, "saved-sample.pdf")), samplePdf);

  await foregroundAddress.fill(fixture.origin + "/pdf-embed");
  await foregroundAddress.press("Enter");
  await foregroundBrowser.getByLabel("Embedded PDF").waitFor();
  assert.equal((await waitForPdfViewer()).docTitle, "sample.pdf");

  await foregroundAddress.fill(fixture.origin + "/pdf-blob");
  await foregroundAddress.press("Enter");
  await foregroundBrowser.getByLabel("Blob PDF").waitFor();
  assert.equal((await waitForPdfViewer()).numPages, 1);

  await foregroundAddress.fill(fixture.origin + "/pdf-untrusted");
  await foregroundAddress.press("Enter");
  await foregroundBrowser.getByLabel("Untrusted extension").waitFor();
  const untrustedFrames = await app.evaluate(({ BrowserWindow }) => {
    const page = BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible()).webContents;
    return page.mainFrame.framesInSubtree.map(frame => frame.url);
  });
  assert.ok(!untrustedFrames.some(url => url.startsWith("chrome-extension://")), JSON.stringify(untrustedFrames));

  // An older desktop main process can lack the handler after a renderer update.
  await app.evaluate(({ ipcMain }) => ipcMain.removeHandler("browser:library"));
  await foregroundBrowser.getByRole("button", { name: "Save to library" }).click();
  await foregroundBrowser.page().locator("[data-sonner-toast]").getByText(/restart the desktop app/).waitFor();
  assert.equal(await foregroundBrowser.getByRole("button", { name: "Close library panel" }).count(), 0);

  console.log("Electron browser: find in page, hard reload, zoom, multi-tab opening, text selection, element picker and selection assistant, desktop authentication, shared reads, accessibility snapshots and element references, agent isolation, revocation, profile isolation and restart, download completion and cancellation, viewport simulation, idle recovery and PDF viewing");
} finally {
  await app?.close();
  gateway.server.close();
  gateway.server.closeAllConnections();
  fixture.server.close();
  fixture.server.closeAllConnections();
  await rm(stateDir, { recursive: true, force: true });
}
