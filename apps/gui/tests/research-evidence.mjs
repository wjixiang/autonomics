import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile, readdir, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { PDFDocument, degrees, PDFName } from "pdf-lib";
import { createHash } from "node:crypto";
const root = await mkdtemp(join(tmpdir(), "phase3-"));
await writeFile(join(root, ".synthetic-fixture"), "test");
let host,
  backend,
  browser,
  page,
  log = "";
const base = "http://127.0.0.1:14593";
const vite = spawn(process.execPath, [
  "node_modules/vite/bin/vite.js",
  "--host",
  "127.0.0.1",
  "--port",
  "14593",
  "--strictPort",
  "--bypass-lock",
]);
for (const p of [vite.stdout, vite.stderr]) p.on("data", (v) => (log += v));
async function boot() {
  host = spawn(
    "../../target/debug/examples/bibliography_management_native",
    [],
    { env: { ...process.env, BIB_TEST_FIXTURE_DIR: root } },
  );
  let text = "";
  for (const p of [host.stdout, host.stderr]) p.on("data", (v) => (text += v));
  for (
    let n = 0;
    !text.includes("BIB_MANAGEMENT_ADDR=") || !log.includes(base);
    n++
  ) {
    if (n > 3600 || host.exitCode !== null || vite.exitCode !== null)
      throw Error(text + log.slice(-600));
    await new Promise((r) => setTimeout(r, 50));
  }
  backend = "http://" + text.match(/BIB_MANAGEMENT_ADDR=(\S+)/)[1];
}
async function api(path, body, method = body ? "POST" : "GET") {
  const form = body instanceof FormData;
  const res = await fetch(backend + "/api/v1/" + path, {
    method,
    body: form ? body : JSON.stringify(body),
    headers: form ? {} : { "Content-Type": "application/json" },
  });
  const data = await res.text();
  if (!res.ok) throw Error(path + " " + res.status + " " + data.slice(0, 300));
  return data ? JSON.parse(data) : {};
}
async function open() {
  page = await browser.newPage({ viewport: { width: 1450, height: 960 } });
  page.setDefaultTimeout(90000);
  page.on("pageerror", (e) => console.error(e.message.slice(0, 150)));
  await page.route(base + "/", (r) =>
    r.fulfill({
      contentType: "text/html",
      body: '<html lang="en"><body></body></html>',
    }),
  );
  await page.route("**/api/v1/**", async (r) => {
    try {
      const u = new URL(r.request().url());
      await r.fulfill({
        response: await r.fetch({ url: backend + u.pathname + u.search }),
      });
    } catch {
      await r.abort().catch(() => {});
    }
  });
  for (let attempt = 0; ; attempt++) {
    await page.goto(base);
    try {
      await page.evaluate(async () => {
        await import("/src/app.css");
        const { default: R } = await import("/@react-refresh");
        R.injectIntoGlobalHook(window);
        window.$RefreshReg$ = () => {};
        window.$RefreshSig$ = () => (t) => t;
        window.__vite_plugin_react_preamble_installed__ = true;
        window.e = await import("/src/features/research/index.ts");
        window.w = await import("/src/features/wiki/evidence-links.tsx");
      });
      break;
    } catch (err) {
      if (attempt >= 2 || !String(err).includes("dynamically imported module"))
        throw err;
    }
  }
}
async function upload(id, bytes) {
  const form = new FormData();
  form.append(
    "file",
    new Blob([bytes], { type: "application/pdf" }),
    "paper.pdf",
  );
  return (await api("bib/articles/" + id + "/attachments", form)).attachment;
}
const ids = [],
  expected = [];
try {
  await boot();
  const entry = await api("wiki/entries", {
    title: "Review",
    content: "Original paragraph",
  });
  for (let n = 0; n < 20; n++) {
    const { article } = await api("bib/articles/manual", {
      title: "Paper " + n + (n === 19 ? " 合成证据" : ""),
      id: "",
      source: "manual",
      authors: [],
      keywords: [],
      pub_types: [],
      identifiers: [{ kind: "doi", value: "10.1000/phase3." + n }],
    });
    ids.push(article.id);
    const pdf = await PDFDocument.create();
    const excerpts = [
      "Design: randomized; n=40",
      n % 2 ? "Conclusion: refutes" : "Conclusion: supports",
    ];
    for (let i = 0; i < 2; i++) {
      const sheet = pdf.addPage([400, 520]);
      sheet.drawText(excerpts[i], { x: 60, y: 410, size: 12 });
      sheet.drawRectangle({
        x: 60,
        y: 300,
        width: 140,
        height: 32,
        opacity: 0.2,
      });
      sheet.drawText("Evidence " + n + " page " + i, {
        x: 60,
        y: 310,
        size: 15,
      });
      if (i) sheet.setRotation(degrees(90));
    }
    const bytes = await pdf.save();
    const f = await upload(article.id, bytes);
    assert.equal(
      f.storage_hash,
      createHash("sha256").update(bytes).digest("hex"),
    );
    for (const [i, kind] of [
      "highlight",
      "underline",
      "area",
      "comment",
    ].entries()) {
      const mark = {
        kind,
        content: [
          "Design: randomized; n=40",
          n % 2 ? "Conclusion: refutes" : "Conclusion: supports",
          "Area",
          "User note",
        ][i],
        tags: ["topic-" + i],
        page: (i % 2) + 1,
        comment: "Review " + i,
        color: i % 2 ? "#ffd400" : "#45aaff",
        rects: [
          {
            left: 0.15,
            top: i < 2 ? 0.78 : 300 / 520,
            width: 0.37,
            height: i < 2 ? 0.04 : 32 / 520,
            space: "pdf",
          },
        ],
      };
      const { annotation: a } = await api(
        "bib/articles/" + article.id + "/attachments/" + f.key + "/annotations",
        mark,
      );
      assert.equal(a.kind, kind);
      expected.push({
        id: a.id,
        key: f.key,
        hash: f.storage_hash,
        page: mark.page,
        rects: mark.rects,
        article: article.id,
      });
    }
    if (!n) {
      pdf.addPage();
      await upload(article.id, await pdf.save());
    }
  }
  console.log(
    "PASS · 20 articles, 80 mixed marks, rotated pages and non-preferred attachment",
  );
  browser = await chromium.launch({
    executablePath: process.env.PDF_TEST_CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  await open();
  await page.evaluate(async () => {
    window.qa = await import("/src/features/bibliography/answer.ts");
  });
  const answers = await page.evaluate(async () => {
    const summary = [];
    for (const query of [
      "Conclusion",
      "Conclusion NOT refutes",
      "10.1000/phase3.0",
      "合成证据",
      "nonexistentxyz",
      "Design",
    ]) {
      const result = await qa.answer(query, true);
      const anchors = [];
      for (const s of result.quotes) {
        const target = await e.resolve(s);
        anchors.push([
          target.articleId,
          target.attachmentKey,
          target.expectedHash,
          target.search.annotationId,
          target.search.page,
        ]);
      }
      summary.push({
        query,
        anchors,
        gaps: result.gaps.length,
        stances: result.quotes.map((s) => qa.stance(s.mark.content)),
      });
    }
    return summary;
  });
  console.log(answers.map((a) => [a.query, a.anchors.length, a.gaps]));
  for (const answer of answers)
    for (const [article, key, hash, id, page] of answer.anchors)
      assert.ok(
        expected.some(
          (m) =>
            m.article === article &&
            m.id === id &&
            m.page === page &&
            m.hash === hash &&
            m.key === key,
        ),
      );
  assert.deepEqual(
    answers.map((a) => a.anchors.length),
    [20, 10, 2, 0, 0, 20],
  );
  assert.equal(answers[3].gaps, 1);
  assert.equal(
    answers[0].stances.filter((s) => s.includes("Refutes")).length,
    10,
  );
  assert.ok(answers[1].stances.every((s) => s.includes("Supports")));
  assert.ok(answers[5].stances.every((s) => s.includes("Insufficient")));
  const note = await page.evaluate(
    async ({ ids, entry }) => {
      const pool = [];
      for (const id of ids) pool.push(...e.sources(await e.detail(id)));
      if (pool.length !== 80) throw Error("Pool " + pool.length);
      const standalone = await e.saveNote({
        ...e.newNote(),
        title: "Standalone",
        text: "Personal",
      });
      await e.saveNote({
        ...e.newNote(ids[0]),
        title: "Article",
        text: "Child",
      });
      const pair = e.generate({ ...e.newNote(), title: "Pair" }, [
        pool[0],
        pool[4],
      ]).note;
      if (pair.paragraphs.length !== 2) throw Error("Pair");
      await e.saveNote(pair);
      const draft = e.generate({ ...e.newNote(), title: "Review" }, pool).note;
      draft.question = "Do the studies agree?";
      draft.paragraphs[0].text = "Manual change";
      draft.paragraphs[0].ai = "Model summary";
      draft.matrix = e.matrixFor(draft);
      draft.matrix[ids[0]].sample = {
        value: "41",
        edited: true,
        verified: true,
        paragraph: draft.paragraphs[0].id,
      };
      const regenerated = e.generate(draft, pool).note;
      regenerated.matrix = e.matrixFor(regenerated);
      const result = await e.saveNote(regenerated);
      await w.appendEvidence(entry.id, e.markdown(result, result.paragraphs));
      return result;
    },
    { ids, entry },
  );
  await page.evaluate(
    ({ note, ids }) => {
      const claim = e.matrixFor({ ...note, question: "Conclusion" })[ids[0]]
        .evidence;
      if (
        claim.value !== "Conclusion: supports" ||
        claim.paragraph !== note.paragraphs[1].id ||
        claim.verified
      )
        throw Error("matrix provenance");
      const notice = e.newNote();
      notice.relations = ["correction", "retraction", "new version"].map(
        (kind) => ({
          kind,
          basis: "source",
          from: ids[1],
          to: ids[0],
          checked: "2026-01-01",
        }),
      );
      const before = JSON.stringify(note);
      const tasks = e.reviewTasks([note, notice]);
      if (
        tasks.length !== 3 ||
        tasks.some(
          (t) =>
            t.paragraphs.length !== 4 ||
            t.cells.length !== 5 ||
            !t.paragraphs[0].source.citekey,
        ) ||
        before !== JSON.stringify(note)
      )
        throw Error("impact");
      if (
        !qa.stance("结论：补充证据").includes("Supplements") ||
        !qa.stance("Conclusion: does not support").includes("Insufficient")
      )
        throw Error("unsupported statement");
    },
    { note, ids },
  );
  assert.equal(note.paragraphs[0].text, "Manual change");
  assert.equal(note.matrix[ids[0]].sample.value, "41");
  assert.equal(note.matrix[ids[1]].limitations.value, "");
  assert.equal(note.matrix[ids[1]].conclusion.value, "refutes");
  assert.equal(note.matrix[ids[0]].conclusion.value, "supports");
  await assert.rejects(
    api("bib/research-notes", { ...note, revision: 0 }, "PUT"),
    /409/,
  );
  console.log(
    "PASS · two-paper draft, standalone, child, matrix, conflict, Wiki append",
  );
  await page.close();
  host.kill();
  await once(host, "exit");
  await boot();
  await open();
  const wiki = await api("wiki/entries/" + entry.id);
  assert.match(wiki.content, /Original paragraph/);
  assert.match(wiki.content, /Manual change/);
  const result = await page.evaluate(
    async ({ expected, wiki }) => {
      const notes = await e.notes();
      const note = notes.find((n) => n.title === "Review");
      const links = await w.rebuildLinks(notes, await w.wikiPages());
      const refs = e.references(wiki.content);
      let count = 0;
      for (const ref of refs) {
        const p = note.paragraphs.find((p) => p.id === ref.paragraph);
        const original = expected.find((a) => a.id === p.source.mark.id);
        const target = await e.resolve(p.source);
        if (
          target.articleId !== original.article ||
          target.expectedHash !== original.hash ||
          target.attachmentKey !== original.key ||
          target.search.page !== original.page ||
          p.source.mark.rects.length !== original.rects.length ||
          original.rects.some((r, i) =>
            Object.entries(r).some(([k, v]) => p.source.mark.rects[i][k] !== v),
          ) ||
          ![note.id, p.id, original.id, original.article].every((k) =>
            links.get(k)?.has(wiki.id),
          )
        )
          throw Error(
            "mismatch " +
              JSON.stringify({
                target,
                original,
                rects: p.source.mark.rects,
                reverse: [note.id, p.id, original.id, original.article].map(
                  (k) => links.get(k)?.has(wiki.id),
                ),
              }),
          );
        count++;
      }
      return [count, new Set(refs.map((r) => r.paragraph)).size, notes.length];
    },
    { expected, wiki },
  );
  assert.deepEqual(result, [80, 80, 4]);
  console.log(
    "PASS · restart 80/80 Wiki → note → article/key/hash/page/rects, reverse index",
  );
  await api("wiki/entries/" + entry.id, { new_title: "Renamed" }, "PUT");
  const back = () =>
    page.evaluate(async (id) => {
      const index = await w.rebuildLinks(await e.notes(), await w.wikiPages());
      return [...(index.get(id)?.values() ?? [])].map((p) => p.title);
    }, note.id);
  assert.deepEqual(await back(), ["Renamed"]);
  await api("wiki/entries/" + entry.id, undefined, "DELETE");
  assert.deepEqual(await back(), []);
  await api("wiki/entries/" + entry.id + "/restore", {});
  assert.deepEqual(await back(), ["Renamed"]);
  const source = note.paragraphs[0].source;
  const check = (s) =>
    page.evaluate(async (s) => {
      try {
        return (await e.resolve(s)).articleId;
      } catch (error) {
        return String(error);
      }
    }, s);
  assert.match(await check({ ...source, hash: "changed" }), /Version changed/);
  assert.match(await check({ ...source, key: "gone" }), /missing/);
  assert.match(
    await check({ ...source, mark: { ...source.mark, rects: [] } }),
    /Selection changed/,
  );
  const library = join(root, "literature");
  const original = (await readdir(library, { recursive: true })).find(
    (name) => name.endsWith("paper.pdf") && name.includes(source.key),
  );
  assert.ok(original);
  await rename(join(library, original), join(root, "missing.pdf"));
  assert.match(await check(source), /Attachment unavailable/);
  const gap = await page.evaluate(async () => {
    const { answer } = await import("/src/features/bibliography/answer.ts");
    const { gaps, quotes } = await answer("10.1000/phase3.0");
    return [gaps.length, quotes.length];
  });
  assert.deepEqual(gap, [1, 0]);
  await rename(join(root, "missing.pdf"), join(library, original));
  await api("bib/articles/" + ids[0], undefined, "DELETE");
  assert.match(await check(source), /unavailable/);
  await api("bib/articles/" + ids[0] + "/restore", {});
  assert.equal(await check(source), ids[0]);
  console.log(
    "PASS · rename, recycle, restore, version mismatch and invalid selection",
  );
  const rendered = await page.evaluate(async () => {
    const { openPdfReader } = await import("/src/features/reader/index.ts");
    const note = (await e.notes()).find((n) => n.title === "Review");
    let count = 0;
    for (const p of note.paragraphs) {
      const s = p.source;
      const handle = await openPdfReader({
        articleId: s.article,
        attachmentKey: s.key,
        title: s.title,
        expectedHash: s.hash,
        search: { page: s.mark.page, annotationId: s.mark.id },
      });
      const selector =
        '.reader-page-wrapper[data-page="' +
        s.mark.page +
        '"] .reader-annotation[data-annotation-id="' +
        s.mark.id +
        '"]';
      for (let n = 0; n < 250 && !document.querySelector(selector); n++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      const mark = document.querySelector(selector);
      if (!mark || mark.dataset.kind !== s.mark.kind)
        throw Error("missing rendered mark " + s.mark.kind);
      count++;
      handle.close();
    }
    return count;
  });
  assert.equal(rendered, 80);
  console.log(
    "PASS · 80/80 reader opens paint the exact annotation on its page",
  );
  const exported = await page.evaluate(async (s) => {
    const { annotatedCopy } =
      await import("/src/features/reader/annotated-copy.ts");
    const { fetchBibFulltextRaw } = await import("/src/gateway.ts");
    const raw = await fetchBibFulltextRaw(s.article, s.key, s.hash);
    return Array.from(
      await annotatedCopy(raw.bytes, (await e.detail(s.article)).annotations),
    );
  }, source);
  const out = await PDFDocument.load(new Uint8Array(exported));
  if (process.env.BIB_ANNOTATED_PDF)
    await writeFile(process.env.BIB_ANNOTATED_PDF, new Uint8Array(exported));
  assert.deepEqual(
    out
      .getPages()
      .flatMap((p) =>
        p.node
          .Annots()
          .asArray()
          .map((a) =>
            out.context.lookup(a).get(PDFName.of("Subtype")).toString(),
          ),
      )
      .sort(),
    ["/Highlight", "/Square", "/Text", "/Underline"],
  );
  assert.equal(await check(source), ids[0]);
  console.log(
    "PASS · exported four native annotation types, unchanged source SHA-256",
  );
  const from = ids[1],
    to = (
      await api("bib/articles/manual", {
        title: "Paper 1",
        id: "",
        source: "manual",
        authors: [],
        keywords: [],
        pub_types: [],
        identifiers: [],
      })
    ).article.id;
  const revisions = {};
  for (const id of [from, to])
    revisions[id] = (await api("bib/articles/" + id)).revision;
  await api("bib/duplicates/merge", {
    source_ids: [from],
    target_id: to,
    expected_revisions: revisions,
  });
  assert.equal(
    await check(note.paragraphs.find((p) => p.source.article === from).source),
    to,
  );
  console.log("PASS · merged article redirects original annotation");
  await page.evaluate(async (id) => {
    const view = await import("/tests/wiki-images-mount.tsx");
    view.mount(id);
  }, entry.id);
  const panel = page.locator("details[data-evidence]");
  await panel.locator("summary").first().click();
  await panel.locator("details summary").first().click();
  await panel
    .locator("details")
    .first()
    .getByText(/Repair/)
    .click();
  const choose = page.locator("dialog [data-paragraph] select").first();
  await choose.waitFor();
  const alternative = await choose
    .locator("option")
    .nth(2)
    .getAttribute("value");
  page.once("dialog", (d) => d.accept());
  await choose.selectOption(alternative);
  await page.getByRole("button", { name: "Save note", exact: true }).click();
  await page.getByText("Saved", { exact: true }).waitFor();
  const replaced = (await api("bib/research-notes")).notes.find(
    (n) => n.id === note.id,
  );
  assert.equal(replaced.paragraphs[0].prior[0].mark.id, source.mark.id);
  assert.equal(replaced.paragraphs[0].source.mark.id, alternative);
  assert.equal(replaced.paragraphs[0].text, "Manual change");
  assert.equal(replaced.matrix[ids[0]].sample.verified, false);
  assert.equal((await api("wiki/entries/" + entry.id)).content, wiki.content);
  console.log(
    "PASS · actual missing bytes and explicit repair from Wiki retain snapshots and published text",
  );
  await page.close();
  await open();
  await page.evaluate(async () => {
    const { mountBibliography } =
      await import("/tests/bibliography-menu-mount.tsx");
    mountBibliography(document.body);
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  for (const title of ["Paper 0", "Paper 3"])
    await page
      .getByRole("checkbox", { name: "Select " + title, exact: true })
      .click();
  await button("Open library menu").click();
  await page
    .getByRole("menuitem", { name: "Research notes", exact: true })
    .click();
  await page.getByText("证据问答 / Evidence Q&A").click();
  await page.getByPlaceholder(/问题关键词/).fill("10.1000/phase3.3");
  await button("查找原文 / Find evidence").click();
  await button("预览引用 / Preview excerpts").click();
  await button("Cancel").last().click();
  await page.getByText("证据问答 / Evidence Q&A").click();
  await page.getByLabel("Note title").fill("GUI draft");
  await button("Preview draft").click();
  await button("Apply draft").click();
  assert.equal(await page.locator("[data-paragraph]").count(), 8);
  await page
    .getByLabel("Draft", { exact: true })
    .first()
    .fill("Edited by hand");
  await page.getByText("Relationships and review", { exact: true }).click();
  await page.getByLabel("Source", { exact: true }).selectOption(ids[0]);
  await page.getByLabel("Target", { exact: true }).selectOption(ids[3]);
  await page
    .getByLabel("Relationship", { exact: true })
    .selectOption({ label: "retraction" });
  await button("Record").click();
  await page
    .getByText(/Review .*p\.1/)
    .first()
    .waitFor();
  await button("Save note").click();
  await page.getByText("Saved", { exact: true }).waitFor();
  await page.getByText("Relationships and review", { exact: true }).click();
  await page.getByLabel("Wiki", { exact: true }).selectOption(entry.id);
  await button("Insert into Wiki (8)").click();
  await page.getByText("Inserted into Wiki", { exact: true }).waitFor();
  if (process.env.BIB_NOTES_SCREENSHOT)
    await page.screenshot({ path: process.env.BIB_NOTES_SCREENSHOT });
  await button("Open source").first().click();
  await page.locator(".reader-annotation-editor").waitFor();
  await page.getByLabel("All tags").selectOption("topic-1");
  await page
    .locator(".reader-annotation[data-kind=underline]")
    .first()
    .waitFor({ state: "attached" });
  assert.equal(await page.locator(".reader-annotation-list-item").count(), 1);
  await page.getByLabel("All tags").selectOption("");
  await page.getByLabel("All colors").selectOption("#ffd400");
  assert.equal(await page.locator(".reader-annotation-list-item").count(), 2);
  await page.getByLabel("All colors").selectOption("");
  const download = page.waitForEvent("download");
  await button("Download region PNG").click();
  assert.equal((await download).suggestedFilename(), "region-1.png");
  await page.locator("[data-action=tool-area]").click();
  const box = await page
    .locator('.reader-page-wrapper[data-page="1"]')
    .boundingBox();
  await page.mouse.move(box.x + 80, box.y + 110);
  await page.mouse.down();
  await page.mouse.move(box.x + 190, box.y + 180);
  await page.mouse.up();
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".reader-annotation-list-item").length === 5,
  );
  console.log(
    "PASS · GUI draft, manual edit, insert, reader jump, filters, PNG and region creation",
  );
  await page.locator("[data-action=fit-page]").click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".reader-text-layer span").length >= 2 &&
      !document.querySelector(".reader-page-wrapper.rendering"),
  );
  await page.locator("[data-action=tool-underline]").click();
  await page.evaluate(() => {
    const first = Array.from(
      document.querySelectorAll(
        '.reader-page-wrapper[data-page="1"] .reader-text-layer span',
      ),
    ).find((span) => span.textContent.startsWith("Evidence"));
    const last = document.querySelector(
      '.reader-page-wrapper[data-page="2"] .reader-text-layer span',
    );
    const range = document.createRange();
    range.setStart(first.firstChild, 0);
    range.setEnd(last.firstChild, last.textContent.length);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    last.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".reader-annotation-list-item").length === 7,
  );
  const savedMarks = (
    await api(
      "bib/articles/" + ids[0] + "/attachments/" + source.key + "/annotations",
    )
  ).annotations;
  const newLines = savedMarks.filter(
    (a) => a.kind === "underline" && !a.comment,
  );
  assert.deepEqual(
    newLines.map((a) => [a.page, a.content]),
    [
      [1, "Evidence 0 page 0"],
      [2, "Conclusion: supports"],
    ],
  );
  const anchors = await page.evaluate(async () => {
    const { answer } = await import("/src/features/bibliography/answer.ts");
    const { quotes } = await answer("10.1000/phase3.0");
    return quotes.map((s) => [s.mark.id, s.mark.page, s.hash]);
  });
  for (const mark of newLines)
    assert.ok(
      anchors.some(
        ([id, page, hash]) =>
          mark.id === id && mark.page === page && hash === source.hash,
      ),
    );
  assert.equal(new Set(anchors.map(([id]) => id)).size, 4);
  console.log("PASS · native cross-page underline stores separate page quotes");
} catch (e) {
  console.error(
    await page
      ?.locator("body")
      .innerText({ timeout: 1000 })
      .then((t) => t.slice(-350))
      .catch(() => ""),
  );
  throw e;
} finally {
  await browser?.close();
  vite.kill();
  if (host?.exitCode === null) host.kill();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
