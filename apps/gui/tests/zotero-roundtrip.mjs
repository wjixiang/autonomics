// Two independent temporary databases, using the UI's importer and exporter.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { build } from "esbuild";
import { unzipSync } from "fflate";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: ["zotero-export", "zotero-bundle-runner", "zotero-stream"]
      .map((n) => 'export * from "./src/features/bibliography/' + n + '.ts"')
      .join("\n"),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const { exportZoteroLibrary, migrateZoteroBundle, scanZoteroFile } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64")
);
const openPdf = async (file) => {
  const task = getDocument({ data: await file.arrayBuffer() });
  const pdf = await task.promise;
  return { view: async (page) => (await pdf.getPage(page)).view, close: () => task.destroy() };
};
const pdf = await readFile("../../tools/zotero-extractor/test/fixtures/synthetic-cross-page-mixed-notes.pdf");
const sourceLabel = "synthetic-versions";
const original = {
  items: [
    {
      key: "BOOK",
      title: "译著",
      itemType: "book",
      unknown: "原值",
      date: "2020-02-01",
      creators: [
        { creatorType: "author", name: "机构" },
        { creatorType: "translator", lastName: "李" },
      ],
      notes: [{ key: "N", note: "<p>原稿</p>" }],
      collections: ["C"],
      attachments: [
        {
          key: "F",
          path: "test.pdf",
          annotations: [
            {
              key: "H",
              annotationType: "highlight",
              annotationColor: "#ffff00",
              annotationText: "text",
              annotationComment: "remark",
              annotationPosition: JSON.stringify({
                pageIndex: 0,
                rects: [[20, 20, 60, 60]],
                nextPageRects: [[10, 10, 20, 20]],
              }),
            },
            { key: "U", annotationType: "unknown", custom: { value: 42 } },
          ],
        },
      ],
    },
  ],
  collections: [{ key: "C", name: "文集" }],
};
let files = [new File([pdf], "test.pdf", { type: "application/pdf" })],
  contents = new File([JSON.stringify(original)], "zotero.json");
if (process.env.BIB_TEST_LARGE) {
  const padding = new Blob([" ".repeat(1024 * 1024)]);
  contents = new File([...Array(129).fill(padding), contents], "large.json");
}
let baseline;
for (const pass of [1, 2]) {
  const server = spawn("../../target/debug/examples/bibliography_management_native", [], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const addr = String((await once(server.stdout, "data"))[0]).match(/BIB_MANAGEMENT_ADDR=(\S+)/)[1];
    const call = async (path, init) => {
      const response = await fetch("http://" + addr + "/api/v1" + path, init);
      if (!response.ok) throw new Error(path + " " + (await response.text()));
      return response;
    };
    const request = async (method, path, body, options) =>
      (
        await call(path, {
          method,
          headers: {
            "content-type": "application/json",
            ...(options?.migration ? { "x-zotero-migration": options.migration } : {}),
          },
          body: JSON.stringify(body),
        })
      ).json();
    const get = (path) => request("GET", path);
    const upload = async (id, file, options) => {
      const body = new FormData();
      body.append("file", file, file.name);
      body.append("preferred", String(options.preferred));
      body.append("migration_key", options.migrationKey);
      return (
        await call("/bib/articles/" + id + "/attachments", {
          method: "POST",
          body,
          headers: { "x-zotero-migration": options.migration },
        })
      ).json();
    };
    const report = await migrateZoteroBundle({
      sourceLabel,
      contents,
      files,
      plan: await scanZoteroFile(contents),
      persistProgress: true,
      openPdf,
      request,
      upload,
      progress: () => {},
      noteText: (s) => s.replace(/<[^>]+>/g, ""),
    });
    assert.deepEqual(report.errors, []);
    const page = await get("/bib/articles");
    assert.equal(page.associations.length, 1);
    const path = "/bib/articles/" + page.articles[0].id;
    const { article, revision, annotations, attachments } = await get(path);
    const positions = annotations
      .filter((a) => a.kind === "highlight")
      .sort((a, b) => a.page - b.page)
      .map((a) => [a.page, a.rects, a.comment, a.color]);
    assert.equal(positions.length, 2);
    const raw = async (id, key) =>
      new Uint8Array(await (await call("/bib/articles/" + id + "/attachments/" + key + "/raw")).arrayBuffer());
    assert.deepEqual(Buffer.from(await raw(article.id, attachments[0].key)), pdf);
    const notePath = "/bib/import/zotero-notes/" + report.mappings.find((m) => m.type === "note").target + "/view";
    const note = await get(notePath);
    if (pass === 1) {
      baseline = positions;
      await request("PUT", path, {
        ...article,
        title: "修订译著",
        expected_revision: revision,
        extra_fields: { ...article.extra_fields, publisher: "中文出版社" },
      });
      await request("PUT", notePath, { html: "<b>修订稿</b>", plain: "修订稿", expected_revision: note.revision });
      const zip = unzipSync(await exportZoteroLibrary(sourceLabel, get, raw, openPdf));
      contents = new File([zip["zotero.json"]], "zotero.json");
      files = Object.entries(zip)
        .filter(([path]) => path.startsWith("files/"))
        .map(([path, data]) => {
          const file = new File([data], path.split("/").pop(), { type: "application/pdf" });
          Object.defineProperty(file, "webkitRelativePath", { value: "export/" + path });
          return file;
        });
    } else {
      assert.equal(article.title, "修订译著");
      assert.equal(article.extra_fields.publisher, "中文出版社");
      assert.equal(article.authors[0].last_name, "机构");
      assert.equal(note.html, "<b>修订稿</b>");
      assert.deepEqual(positions, baseline);
      const rawItem = JSON.parse(article.extra_fields["zotero.raw"]);
      assert.equal(rawItem.unknown, "原值");
      assert.equal(rawItem.attachments[0].annotations.find((a) => a.key === "U").custom.value, 42);
      assert.equal(rawItem.creators[1].creatorType, "translator");
      const edition = new File([pdf, "\n%new edition"], "v2.pdf", { type: "application/pdf" });
      const post = new FormData();
      post.append("file", edition);
      post.append("preferred", "false");
      const second = (await (await call(path + "/attachments", { method: "POST", body: post })).json()).attachment;
      const destination = path + "/attachments/" + second.key + "/annotations";
      const old = annotations.find((a) => a.kind === "highlight");
      const copy = (hash) =>
        request("POST", destination, {
          kind: old.kind,
          page: 2,
          rects: positions[1][1],
          content: "new quote",
          comment: old.comment,
          tags: ["edition-target:" + hash, "edition-source:" + old.id],
        });
      await assert.rejects(copy(attachments[0].storage_hash), /Edition changed/);
      await copy(second.storage_hash);
      await assert.rejects(copy(second.storage_hash), /Edition changed/);
      assert.equal((await get(destination)).annotations.length, 1);
      assert.deepEqual(
        (await get(path)).annotations.find((a) => a.id === old.id),
        old,
      );
      console.log("PASS edition repair with stale and duplicate guards");
      console.log(
        "PASS isolated ZIP roundtrip including edited article, rich note, membership, PDF, unknown type and both page anchors",
      );
    }
  } finally {
    server.kill();
    await once(server, "exit");
  }
}
