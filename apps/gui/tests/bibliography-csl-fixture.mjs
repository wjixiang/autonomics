import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import CSL from "citeproc";

const locale = readFileSync(new URL("../src/features/bibliography/csl/locales-en-US.xml", import.meta.url), "utf8");
const style = `<style xmlns="http://purl.org/net/xbiblio/csl" version="1.0" class="in-text">
  <info><title>Phase 2 fixture</title><id>urn:autonomics:fixture</id><updated>2026-01-01T00:00:00Z</updated></info>
  <citation><layout prefix="[" suffix="]"><text variable="citation-number"/></layout></citation>
  <bibliography><layout><text variable="title" prefix="Test / "/></layout></bibliography>
</style>`;
const engine = new CSL.Engine({
  retrieveLocale: () => locale,
  retrieveItem: id => ({ id, type: "article-journal", title: "合成记录" }),
}, style, "en-US");
engine.setOutputFormat("text");
engine.updateItems(["sample"]);
assert.equal(engine.makeCitationCluster([{ id: "sample" }]), "[1]");
assert.equal(engine.makeBibliography()[1].join("").trim(), "Test / 合成记录");
console.log("PASS · custom CSL fixture");
