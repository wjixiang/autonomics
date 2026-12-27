import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import vm from "node:vm";
const context = vm.createContext({});
vm.runInContext(
  readFileSync(new URL("../google-docs/Code.gs", import.meta.url), "utf8"),
  context,
);
const [one, two] = [1, 2].map((v) =>
  JSON.parse(readFileSync(process.argv[2] + "/v" + v + ".json")),
);
assert.throws(() => context.packetFields(one), /Footnotes/);
for (const packet of [one, two]) {
  for (const c of packet.clusters) c.note = 0;
  writeFileSync(
    process.argv[2] + "/docs" + packet.version + ".json",
    JSON.stringify(packet),
  );
}
const fields = context.packetFields(one);
const old = {
  id: one.id,
  version: one.version,
  keys: Object.keys(fields),
  hashes: Object.values(fields),
};
const diff = (next) =>
  context.differences(
    old,
    next,
    (k) => fields[k],
    (s) => s,
  );
assert.ok(diff(two).length > 1);
assert.throws(() => diff(one), /Stale/);
fields.bibliography = "manual";
assert.throws(() => diff(two), /Edited/);
console.log("Google Docs packet checks passed (no live host)");
