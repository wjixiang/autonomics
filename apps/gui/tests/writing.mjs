import { exerciseTaskPane } from "./word-taskpane.mjs";
import { chromium } from "playwright";
import { spawn } from "node:child_process";

import assert from "node:assert/strict";
const host = spawn(
  "../../target/debug/examples/bibliography_management_native",
);
const server = spawn(process.execPath, [
  "node_modules/vite/bin/vite.js",
  "--host",
  "127.0.0.1",
  "--port",
  "14598",
  "--strictPort",
  "--bypass-lock",
]);
const base = "http://127.0.0.1:14598";
let output = "",
  browser,
  page;
for (const child of [host, server])
  for (const pipe of [child.stdout, child.stderr])
    pipe.on("data", (v) => (output += v));
try {
  for (
    let n = 0;
    !output.includes(base) || !output.includes("BIB_MANAGEMENT_ADDR=");
    n++
  ) {
    if (n > 1200 || server.exitCode !== null || host.exitCode !== null)
      throw Error(output);
    await new Promise((r) => setTimeout(r, 75));
  }
  const backend = "http://" + output.match(/BIB_MANAGEMENT_ADDR=(\S+)/)[1];
  const api = async (path, body, method = body ? "POST" : "GET") => {
    const res = await fetch(backend + "/api/v1/bib/" + path, {
      method,
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });
    if (!res.ok) throw Error(await res.text());
    return res.json();
  };
  const create = (title) =>
    api("articles/manual", {
      id: "",
      title,
      source: "manual",
      year: 2024,
      authors: [{ last_name: "Smith", fore_name: "Ada" }],
      keywords: ["fixture"],
      identifiers: [],
      pub_types: [],
    });
  const a = (await create("Alpha")).article;
  const b = (await create("Beta")).article;
  browser = await chromium.launch({
    executablePath: process.env.PDF_TEST_CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  page = await browser.newPage({ viewport: { width: 1450, height: 950 } });
  page.setDefaultTimeout(45000);
  page.on("pageerror", (e) => console.log("page error", e.message));
  await page.route(base + "/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<html lang="en"><body></body></html>',
    }),
  );
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith("/api/v1/bib/"))
      return route.fulfill({ json: {} });
    try {
      const res = await route.fetch({
        url: backend + url.pathname + url.search,
      });
      await route.fulfill({ response: res });
    } catch {
      await route.abort().catch(() => {});
    }
  });
  const mount = async () => {
    await page.goto(base);
    await page.evaluate(async () => {
      await import("/src/app.css");
      const { default: RefreshRuntime } = await import("/@react-refresh");
      RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$ = () => {};
      window.$RefreshSig$ = () => (t) => t;
      window.__vite_plugin_react_preamble_installed__ = true;
      const { mountBibliography } =
        await import("/tests/bibliography-menu-mount.tsx");
      mountBibliography(document.body);
    });
  };
  await mount();
  await page.getByRole("button", { name: "Open library menu" }).click();
  await page.getByRole("menuitem", { name: "Academic writing" }).click();
  const panel = page.locator(".bib-writing");
  await panel.waitFor({ timeout: 8000 });
  await panel.getByPlaceholder(/Search/).fill("Alpha");
  await panel.getByRole("button", { name: /Search/ }).click();
  await panel.getByText("+ Alpha", { exact: true }).click({ timeout: 4000 });
  await panel.getByRole("button", { name: /Review/ }).click();
  await panel.getByRole("button", { name: /Cancel/ }).click({ timeout: 4000 });
  if (process.env.WRITING_OUT)
    await panel.screenshot({ path: process.env.WRITING_OUT + "/editor.png" });
  const files = await page.evaluate(async (id) => {
    const m = await import("/src/features/bibliography/writing/model.ts");
    const s = await import("/src/features/bibliography/writing/styles.ts");
    const f = await import("/src/features/bibliography/writing/formats.ts");
    const w = await import("/src/features/bibliography/writing/word-file.ts");
    const { staticWord } =
      await import("/src/features/bibliography/writing/word.ts");
    const { plan } = await import("/src/features/bibliography/writing/host.ts");
    function ok(test, msg) {
      if (!test) throw Error(msg);
    }
    function fails(fn) {
      try {
        fn();
      } catch {
        return;
      }
      throw Error("Expected failure " + fn);
    }
    const styles = s.catalog();
    const custom = (parent) =>
      '<style xmlns="http://purl.org/net/xbiblio/csl" version="1.0"><info><title>测试</title><id>urn:test</id><issn>0000-0001</issn><link rel="independent-parent" href="' +
      parent +
      '"/></info></style>';
    fails(() => s.install("broken"));
    fails(() => s.install(custom("missing")));
    fails(() => s.install(styles[0].xml));
    s.install(custom(styles[0].id));
    ok(s.matchStyles(s.catalog(), "00000001").length === 1, "ISSN");
    s.removeStyle("urn:test");
    const data = await f.readRecords(
      "@article{accent,author={García, Éva and {中国研究院}},title={{RNA} test},year={2023},custom={test}}",
    );
    ok(
      data.items[0].author[1].literal === "中国研究院" &&
        data.warnings.some((t) => t.includes("custom")),
      JSON.stringify(data),
    );
    const doc = m.newDoc(styles[0].id);
    doc.items = ["Alpha", "Bravo", "Charlie"]
      .map((title, i) => ({
        title,
        id: "paper" + i,
        type: "article-journal",
        author: [{ family: "Smith", given: i === 2 ? "James" : "Ada" }],
        issued: { "date-parts": [[2024]] },
      }))
      .concat(data.items);
    doc.clusters = doc.items.map((i) => m.cluster(i.id));
    doc.clusters[0].refs[0] = {
      id: "paper0",
      prefix: "see",
      locator: "32",
      label: "page",
      suffix: " here",
    };
    doc.clusters[0].lead = "综合证据";
    doc.clusters[1].lead = "Footnote";
    doc.clusters[1].note = 1;
    doc.clusters[2].refs.push({ id: "accent", label: "chapter", locator: "2" });
    const first = m.proposal(null, doc, styles).next;
    ok(
      /2024a/.test(first.bibliography) &&
        /2024b/.test(first.bibliography) &&
        first.fields[doc.clusters[0].id].includes("32"),
      JSON.stringify(first.fields) + first.bibliography,
    );
    const result = {};
    for (const [i, style] of styles.entries()) {
      const packet = m.render(
        { ...doc, style: style.id, locale: i >= 2 ? "zh-CN" : "en-US" },
        styles,
      );
      ok(
        packet.bibliography.includes("Alpha") &&
          packet.bibliography.includes("中国研究院"),
        packet.bibliography,
      );
      result[i + ".docx"] = [...w.wordFile(packet)];
      result[i + ".zip"] = [...f.pandocFiles(packet, styles)];
      ok(
        w.readWord(w.wordFile(packet)).bibliography === packet.bibliography,
        "Word",
      );
    }
    const snap = {
      packet: first,
      controls: [
        ...first.clusters.map((c) => ({
          key: c.id,
          text: first.fields[c.id],
          note: c.note,
        })),
        { key: "bibliography", text: first.bibliography, note: 0 },
      ],
      stamp: "x",
      cursor: 0,
    };
    ok(!plan(snap, first, styles).changes.length, "not idempotent");
    fails(() => plan(snap, { ...first, version: 0 }, styles));
    fails(() =>
      plan(
        { ...snap, controls: [...snap.controls, snap.controls.at(-1)] },
        first,
        styles,
      ),
    );
    const switched = plan(snap, { ...first, style: styles[1].id }, styles).next;
    const reverse = plan(
      { ...snap, controls: snap.controls.toReversed() },
      { ...first, style: styles[1].id },
      styles,
    ).next;
    ok(switched.bibliography !== reverse.bibliography, "reorder");
    ok(
      m.check({
        ...doc,
        items: [{ ...doc.items[0], status: "retracted", title: "" }],
      }).length >= 5,
      "checks",
    );
    const edited = structuredClone(snap);
    edited.controls[0].text = "manual edit";
    ok(
      plan(edited, first, styles).next.warnings.some((w) =>
        w.startsWith("Unrefreshed"),
      ),
      "stale field",
    );
    const moved = structuredClone(snap);
    moved.controls.splice(0, 0, ...moved.controls.splice(1, 1));
    ok(plan(moved, first, styles).next.clusters[0].note === 1, "footnote move");
    const revised = structuredClone(first);
    revised.items[0].title = "Revised title";
    ok(
      plan(snap, revised, styles).next.bibliography.includes("Revised title"),
      "metadata",
    );
    const deleted = plan(snap, { ...first, clusters: [] }, styles).next;
    ok(deleted.items.length === 0 && !deleted.bibliography, "delete");
    const alerts = structuredClone(doc);
    alerts.items[1].alerts = ["correction"];
    alerts.items[0].DOI = alerts.items[1].DOI = "10.1/test";
    ok(m.check(alerts).length === 2, "correction and duplicate");
    const affected = alerts.clusters.filter((c) =>
      c.refs.some((r) => r.id === alerts.items[1].id),
    );
    ok(
      affected.length &&
        affected.every((c) =>
          m
            .check(alerts)
            .some((w) => w.includes("correction") && w.includes(c.id)),
        ),
      "affected citation clusters",
    );
    const copy = staticWord(w.wordFile(first));
    fails(() => w.readWord(copy));
    const bib = await f.bibtex(first);
    ok((await f.readRecords(bib)).items.length === 4, bib);
    ok(
      (await f.readRecords(JSON.stringify(m.cleanItems(first)))).items
        .length === 4,
      "JSON",
    );
    const request = async (method, path, body) => {
      const response = await fetch("/api/v1/bib" + path, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw Error(await response.text());
      return response.json();
    };
    window.reloadCitation = async () => m.refresh(window.manuscript, request);
    window.manuscript = {
      ...doc,
      items: await m.lookup(request, [id]),
      clusters: [m.cluster(id)],
    };
    const fresh = m.proposal(null, await window.reloadCitation(), styles).next;
    ok(
      !m.proposal(fresh, await m.refresh(fresh, request), styles).changes
        .length,
      "refresh twice",
    );
    const saved = JSON.stringify(fresh);
    try {
      await m.refresh(fresh, async () => {
        throw Error("offline");
      });
      throw Error("failed to abort");
    } catch (e) {
      ok(e.message === "offline" && JSON.stringify(fresh) === saved, "offline");
    }

    return {
      ...result,
      "submission.docx": [...copy],
      "pandoc.zip": [...f.pandocFiles(first, styles)],
      "v1.json": JSON.stringify(first),
      "v2.json": JSON.stringify(switched),
      "references.bib": bib,
    };
  }, a.id);
  if (process.env.WRITING_OUT) {
    const { writeFileSync } = await import("node:fs");
    for (const [name, content] of Object.entries(files))
      writeFileSync(
        process.env.WRITING_OUT + "/" + name,
        typeof content === "string" ? content : Buffer.from(content),
      );
  }
  await exerciseTaskPane(browser, backend);
  await api("duplicates/merge", {
    source_ids: [a.id],
    target_id: b.id,
    expected_revisions: {
      [a.id]: (await api("articles/" + a.id)).revision,
      [b.id]: (await api("articles/" + b.id)).revision,
    },
  });
  const next = await page.evaluate(() => window.reloadCitation());
  assert.equal(next.clusters[0].refs[0].id, b.id);
  console.log(
    "Writing GUI, CSL, host plan, DOCX, BibTeX, merged references passed",
  );
} catch (e) {
  console.log(
    (
      await page
        ?.locator(".bib-writing")
        .textContent({ timeout: 500 })
        .catch(() => "")
    )?.slice(-480),
  );
  throw e;
} finally {
  await browser?.close();
  server.kill();
  host.kill();
}
