// End-to-end verification of independent per-container sidebars:
// - Project navigation coexists with independent container sidebars.
// - The library, Wiki and ACP containers manage their own
//   collapsible sidebars, responding to their own toggle buttons and Ctrl+B.
// - Bottom panel renders global events.
// - Mobile layout avoids horizontal overflow and container sidebars open as
//   dismissible overlay drawers.

import { chromium } from "playwright";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";

const port = 1477;
const origin = `http://127.0.0.1:${port}`;
const cacheDir = mkdtempSync(join(tmpdir(), "autonomics-sidebars-"));
let server;
let browser;

try {
  server = await createServer({ cacheDir, server: { host: "127.0.0.1", port, strictPort: true } });
  await server.listen();

  browser = await chromium.launch({
    executablePath:
      process.env.PDF_TEST_CHROMIUM ||
      ["/usr/bin/chromium", "/opt/google/chrome/chrome"].find(existsSync),
    args: ["--no-sandbox"],
  });

  const page = await browser.newPage({
    locale: "en-US",
    viewport: { width: 1440, height: 950 },
  });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.error("PAGE ERROR:", error.stack || error.message);
  });

  await page.route(`${origin}/api/session`, (route) => route.fulfill({ json: {} }));
  await page.route("**/api/v1/**", (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace("/api/v1", "");
    if (path === "/events") return new Promise(() => {});
    if (path === "/state") return route.fulfill({ json: { last_seq: 0 } });
    if (path === "/storage/agents") return route.fulfill({ json: [] });
    if (path === "/bib/collections") {
      return route.fulfill({ json: { collections: [{ id: "c1", name: "Core Papers", article_ids: [] }] } });
    }
    if (path === "/bib/articles") return route.fulfill({ json: { articles: [], total: 0 } });
    if (path === "/bib/health") return route.fulfill({ json: { article_count: 0 } });
    if (path === "/bib/search/status") return route.fulfill({ json: { engine: "legacy" } });
    if (path === "/bib/rss/feeds") {
      return route.fulfill({
        json: {
          feeds: [{ id: "f1", version: 1, spec: { name: "Nature Feed", url: "https://example.org/rss", enabled: true, interval_seconds: 3600, max_items_per_feed: 500 }, unread_count: 0, item_count: 0, last_success_ms: null, next_due_ms: null }],
        },
      });
    }
    if (path === "/bib/rss/items") return route.fulfill({ json: { items: [], next: null } });
    if (path === "/bib/rss/status") return route.fulfill({ json: { scheduler: { running: true, active_checks: 0, last_error: null } } });
    if (path === "/wiki/recycle") {
      const now = Math.floor(Date.now() / 1000);
      return route.fulfill({ json: { items: [
        { entry: { id: "old", title: "Old deletion" }, deleted_at: now - 20 * 86400 },
        { entry: { id: "recent", title: "Recent deletion" }, deleted_at: now },
      ] } });
    }
    if (path === "/wiki/entries" || path === "/wiki/graph") {
      const offset = Number(url.searchParams.get("offset"));
      const now = Math.floor(Date.now() / 1000);
      const entries = Array.from({ length: 201 }, (_, index) => ({
        id: `w${index + 1}`, title: index ? `Wiki note ${index}` : "Spatial Transcriptomics",
        ctime: index ? 1700000000 : now, mtime: index > 1 ? 1700000000 : now,
        tags: index === 200 ? ["last-page"] : index ? [] : ["bio"],
      }));
      if (path === "/wiki/graph") {
        return route.fulfill({ json: {
          nodes: entries.slice(offset, offset + 200),
          edges: offset ? [] : [{ source: "w1", target: "w201" }, { source: "w1", target: "missing" }],
          next_offset: offset ? null : 200,
        } });
      }
      return route.fulfill({ json: { entries: entries.slice(offset, offset + 200) } });
    }
    if (path === "/wiki/entries/w1") {
      return route.fulfill({
        json: { id: "w1", title: "Spatial Transcriptomics", alias: [], tags: ["bio"], content: "# Spatial Transcriptomics\nNotes", mtime: 1700000000 },
      });
    }
    if (path === "/wiki/entries/w1/links") return route.fulfill({ json: { outgoing: [], incoming: [] } });
    if (path === "/wiki/entries/w1/mentions") return route.fulfill({ json: { mentions: [] } });
    if (path === "/wiki/entries/w1/versions") return route.fulfill({ json: { versions: [] } });
    if (["/acp/skills/history", "/acp/presets", "/acp/harnesses", "/acp/workspaces"].includes(path)) {
      return route.fulfill({ json: [] });
    }
    if (path === "/acp/usage") {
      return route.fulfill({
        json: {
          providers: {}, credentials: {}, refreshing: false,
          preferences: { enabled_providers: {}, pinned_providers: [], percentage_display: "used", status_bar_mode: "off", status_bar_windows: {}, poll_interval_secs: 60 },
        },
      });
    }
    if (path === "/acp/sessions") {
      return route.fulfill({
        json: [{ id: "s1", harness_id: "h1", harness_name: "Claude", title: "Analysis Run", cwd: "/tmp", status: "idle", live: false, pending_permissions_count: 0, created_at: "2026-12-01", updated_at: "2026-12-01" }],
      });
    }
    if (path === "/acp/sessions/s1") {
      return route.fulfill({
        json: { id: "s1", harness_id: "h1", harness_name: "Claude", title: "Analysis Run", cwd: "/tmp", additional_dirs: [], permission_mode: "ask", attach_mcp: true, mcp_attached: true, status: "idle", live: false, pending_permissions_count: 0, pending_permissions: [], plan: [], stderr: [], events: [], available_commands: [], config_options: [], created_at: 1700000000, updated_at: 1700000000 },
      });
    }
    if (path === "/acp/sessions/s1/mcp") {
      return route.fulfill({ json: { servers: [], restart_recommended: false } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto(origin, { timeout: 60000 });
  await page.locator("main[data-workbench]").waitFor();

  // 1. Only project navigation is global.
  await page.locator("[data-project-sidebar]").waitFor();
  assert.equal(await page.locator('[data-slot="workbench-sidebar"]').count(), 0);
  assert.equal(await page.locator("[data-secondary-sidebar]").count(), 0);

  const rail = page.getByRole("navigation", { name: "Workbench activity bar" });

  // 2. Bibliography Library owns its own collapsible sidebar + Ctrl+B.
  await rail.getByRole("button", { name: "Bibliography", exact: true }).click();
  await page.locator("aside[data-container-sidebar]:visible").getByText("Core Papers", { exact: true }).waitFor();
  await page.keyboard.press("Control+b");
  await page.locator("aside[data-container-sidebar]").first().waitFor({ state: "hidden" });
  assert.equal(await page.locator("aside[data-container-sidebar]:visible").count(), 0);
  await page.keyboard.press("Control+b");
  await page.locator("aside[data-container-sidebar]:visible").getByText("Core Papers", { exact: true }).waitFor();

  // 3. Wiki workspace has its sidebar open by default; wiki-entry tab toggles its own sidebar on demand.
  await rail.getByRole("button", { name: "Knowledge base", exact: true }).click();
  const dashboard = page.getByTestId("wiki-dashboard");
  await dashboard.getByRole("button", { name: "All entries 201" }).waitFor();
  const rows = dashboard.getByRole("listitem");
  assert.equal(await rows.count(), 8);
  await dashboard.getByRole("button", { name: "New in 7 days 1", exact: true }).waitFor();
  await dashboard.getByRole("button", { name: "Edited in 7 days 1", exact: true }).click();
  assert.equal(await rows.count(), 1);
  await rows.getByText("Wiki note 1", { exact: true }).waitFor();
  await dashboard.getByRole("button", { name: "Deleted in 7 days 1", exact: true }).click();
  assert.equal(await rows.count(), 1);
  await rows.getByText("Recent deletion").waitFor();
  assert.equal(await rows.getByRole("button").count(), 0);
  await dashboard.getByRole("button", { name: "last-page 1" }).click();
  assert.equal(await rows.count(), 1);
  await rows.getByText("Wiki note 200").waitFor();
  await dashboard.getByRole("button", { name: "Clear filter" }).click();
  await dashboard.getByRole("button", { name: "30 days" }).click();
  await dashboard.getByRole("button", { name: /· Edited 1$/ }).click();
  await rows.getByText("Wiki note 1", { exact: true }).waitFor();
  await dashboard.getByRole("button", { name: /· Deleted 1$/ }).first().click();
  await rows.getByText("Old deletion").waitFor();
  await dashboard.getByRole("button", { name: /· New 1$/ }).click();
  assert.equal(await rows.count(), 1);
  await rows.getByText("Spatial Transcriptomics").waitFor();
  await dashboard.getByRole("button", { name: "Clear filter" }).click();
  await dashboard.getByRole("button", { name: "View all" }).click();
  await dashboard.getByRole("button", { name: /Load more/ }).click();
  assert.equal(await rows.count(), 201);
  const preview = dashboard.getByRole("button", { name: "Open full graph" });
  assert.equal(await preview.locator(".wiki-graph-links line").count(), 1);
  await preview.click();
  const graph = page.getByRole("region", { name: "Knowledge graph" });
  await graph.locator('[data-node-id="w201"]').waitFor();
  assert.equal(await graph.locator(".wiki-graph-node").count(), 201);
  assert.equal(await graph.locator(".wiki-graph-links line").count(), 1);
  await page.getByRole("tab", { name: "Knowledge base", exact: true }).click();
  const wikiSidebar = page.locator("aside[data-container-sidebar]:visible");
  await wikiSidebar.getByText("Spatial Transcriptomics", { exact: true }).waitFor();
  await wikiSidebar.getByRole("button", { name: "Spatial Transcriptomics" }).click();
  await page.locator('[data-editor-group] [role="tab"]', { hasText: "Spatial Transcriptomics" }).waitFor();
  // Entry tab starts with its sidebar collapsed for full reading/editing width.
  assert.equal(await page.locator("aside[data-container-sidebar]:visible").count(), 0);
  await page.keyboard.press("Control+b");
  await page.locator("aside[data-container-sidebar]:visible").getByText("Spatial Transcriptomics", { exact: true }).waitFor();

  // 4. Session tabs only have a settings sidebar.
  await rail.getByRole("button", { name: "External ACP", exact: true }).click();
  const acpHome = page.getByTestId("acp-dashboard");
  await acpHome.getByRole("button", { name: "Unarchived 1" }).waitFor();
  await acpHome.getByRole("button", { name: "Running 0" }).click();
  await acpHome.getByText("No matching sessions").waitFor();
  await acpHome.getByRole("button", { name: "Clear filter" }).click();
  await acpHome.getByRole("button", { name: "Claude 1" }).click();
  await acpHome.getByText("Analysis Run").waitFor();
  await acpHome.getByRole("button", { name: "Start session" }).click();
  await page.getByRole("dialog", { name: "New ACP session" }).waitFor();
  await page.keyboard.press("Escape");
  await page.locator('[data-acp-sidebar-tab="list"]').click();
  await page.locator("aside[data-container-sidebar]:visible").getByText("Analysis Run").click();
  await page.locator('[data-acp-session="s1"]').waitFor();
  await page.getByRole("button", { name: "Toggle session settings", exact: true }).click();
  await page.locator('aside[data-container-sidebar][data-sidebar-side="right"]:visible').getByRole("tab", { name: "Session settings" }).waitFor();
  await page.getByRole("button", { name: "Toggle session settings", exact: true }).click();
  assert.equal(await page.locator('aside[data-container-sidebar][data-sidebar-side="left"]:visible').count(), 0);
  await page.keyboard.press("Control+b");
  assert.equal(await page.locator('aside[data-container-sidebar][data-sidebar-side="left"]:visible').count(), 0);

  assert.equal(await rail.getByRole("button", { name: "Toggle bottom panel", exact: true }).count(), 0);
  await page.keyboard.press("Control+j");
  assert.equal(await page.locator("section[data-bottom-panel]").count(), 0);

  // 5. Split-pane narrow container on a wide desktop viewport switches to drawer mode
  //    based on container width (not viewport width), without squishing main content.
  await page.evaluate(async () => {
    const store = await import("/src/app/workbench/workbench-store.ts");
    store.splitEditor();
  });
  // Wait for split layout to settle so the narrow ACP session pane (< 720px) switches to drawer mode
  // and auto-collapses on push -> drawer crossing.
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-acp-session="s1"]')?.closest("[data-sidebar-mode]");
    return el?.getAttribute("data-sidebar-mode") === "drawer";
  });
  assert.equal(await page.locator("aside[data-container-sidebar]:visible").count(), 0, "auto-collapsed on push -> drawer crossing");
  const contentWidthBefore = await page.locator('[data-acp-session="s1"]').evaluate((el) => el.getBoundingClientRect().width);
  await page.getByRole("button", { name: "Toggle session settings", exact: true }).click();
  const drawerAside = page.locator('aside[data-container-sidebar][data-sidebar-mode="drawer"]:visible');
  await drawerAside.waitFor({ state: "visible" });
  const contentWidthAfter = await page.locator('[data-acp-session="s1"]').evaluate((el) => el.getBoundingClientRect().width);
  assert.ok(Math.abs(contentWidthAfter - contentWidthBefore) <= 1, `drawer must not squish content (${contentWidthBefore} -> ${contentWidthAfter})`);
  // Escape closes an open overlay drawer.
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("aside[data-container-sidebar]:visible").count(), 0);
  // Closing the split and refocusing the tab restores push mode on the wide container.
  await page.evaluate(async () => {
    const store = await import("/src/app/workbench/workbench-store.ts");
    store.closeSplit();
    const found = store.allGroups(store.getWorkbenchState().groups)
      .flatMap(([, g]) => g.editors)
      .find((e) => e.kind === "acp-session");
    if (found) store.activateEditorById(found.id);
  });
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-acp-session="s1"]')?.closest("[data-sidebar-mode]");
    return el?.getAttribute("data-sidebar-mode") === "push";
  });

  // 8. Mobile layout fits the viewport and the sidebar can be dismissed.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("[data-mobile-app-bar]").waitFor();
  await page.evaluate(async () => {
    const { openAcpSessionTab } = await import("/src/features/acp/acp-store.ts");
    openAcpSessionTab("s1", "Analysis Run");
  });
  await page.locator('[data-acp-session="s1"]').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
  const appBar = page.locator("[data-mobile-app-bar]");
  assert.equal(await appBar.getByRole("button", { name: "Toggle side bar", exact: true }).count(), 0);
  await appBar.getByRole("button", { name: "Toggle session settings" }).click();
  const mobileDrawer = page.locator('aside[data-container-sidebar][data-sidebar-mode="drawer"]:visible');
  await mobileDrawer.waitFor();
  const backdrop = page.getByRole("button", { name: "Collapse side bar" });
  const backdropBounds = await backdrop.boundingBox();
  const isRight = await mobileDrawer.getAttribute("data-sidebar-side") === "right";
  await backdrop.click({
    position: { x: isRight ? 8 : backdropBounds.width - 8, y: backdropBounds.height / 2 },
  });
  await page.locator("aside[data-container-sidebar]:visible").waitFor({ state: "hidden" });

  await page.getByRole("button", { name: "More", exact: true }).click();
  const moreSheet = page.getByRole("dialog").filter({
    has: page.getByRole("heading", { name: "Workspaces", exact: true }),
  });
  await moreSheet.waitFor();
  const mobileProjects = moreSheet.locator("[data-project-sidebar]");
  for (const name of ["Workspace files", "Git changes"]) {
    await mobileProjects.getByRole("tab", { name }).click();
    await mobileProjects.getByText("No workspaces yet").waitFor();
  }
  assert.equal(await moreSheet.getByRole("button", { name: "Events & notices" }).count(), 0);

  assert.deepEqual(errors, []);
  console.log("PASS: container-sidebars.mjs (all per-container push/drawer sidebar checks passed)");
} finally {
  await browser?.close();
  await server?.close();
  rmSync(cacheDir, { recursive: true, force: true });
}
