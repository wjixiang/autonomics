/** @OnlyCurrentDoc */
function onOpen() {
  DocumentApp.getUi()
    .createMenu("Autonomics")
    .addItem("导入或刷新 / Review JSON", "reviewCitations")
    .addToUi();
}

function reviewCitations() {
  const ui = DocumentApp.getUi();
  const answer = ui.prompt(
    "Autonomics",
    "Paste citations.json",
    ui.ButtonSet.OK_CANCEL,
  );
  if (answer.getSelectedButton() !== ui.Button.OK) return;
  const next = JSON.parse(answer.getResponseText());
  const doc = DocumentApp.getActiveDocument();
  if (doc.getTabs().length !== 1 || doc.getActiveTab().getChildTabs().length)
    throw Error("Use a single tab");
  const body = doc.getBody();
  const store = PropertiesService.getDocumentProperties();
  const key = "autonomics.version";
  const old = JSON.parse(store.getProperty(key) || "null");
  const lookup = (name) => doc.getNamedRanges("Autonomics_" + name);
  function read(name) {
    const ranges = lookup(name);
    if (ranges.length !== 1) throw Error("Missing or duplicate range " + name);
    const elements = ranges[0].getRange().getRangeElements();
    if (elements.length !== 1) throw Error("Fragmented citation " + name);
    const element = elements[0];
    const text = element.getElement().asText();
    const start = element.isPartial() ? element.getStartOffset() : 0;
    const end = element.isPartial()
      ? element.getEndOffsetInclusive()
      : text.getText().length - 1;
    return {
      text,
      start,
      end,
      range: ranges[0],
      value: text.getText().slice(start, end + 1),
    };
  }
  const values = packetFields(next);
  const keys = Object.keys(values);
  const digest = (s) =>
    Utilities.base64Encode(
      Utilities.computeDigest(
        Utilities.DigestAlgorithm.SHA_256,
        s,
        Utilities.Charset.UTF_8,
      ),
    );
  const revision = JSON.stringify({
    id: next.id,
    version: next.version,
    keys,
    hashes: keys.map((k) => digest(values[k])),
  });
  if (Utilities.newBlob(revision).getBytes().length > 8900)
    throw Error("Document index too large");
  function preview() {
    if (
      JSON.stringify(old) !==
      JSON.stringify(JSON.parse(store.getProperty(key) || "null"))
    )
      throw Error("Document changed");
    if (
      !old &&
      (body.getText() ||
        body.getImages().length ||
        keys.some((k) => lookup(k).length))
    )
      throw Error("Start with a blank document");
    return differences(old, next, (k) => read(k).value, digest);
  }
  const diff = preview();
  const before = body.getText();
  if (
    ui.alert(
      "Autonomics v" + next.version,
      next.warnings.concat(diff).join("\n") + "\nApply?",
      ui.ButtonSet.YES_NO,
    ) !== ui.Button.YES
  )
    return;
  const lock = LockService.getDocumentLock();
  lock.waitLock(5000);
  try {
    if (
      body.getText() !== before ||
      JSON.stringify(diff) !== JSON.stringify(preview())
    )
      throw Error("Document changed");
    for (const name of keys.slice().reverse()) {
      const value = values[name];
      let text, start;
      if (old) {
        const current = read(name);
        if (current.value === value) continue;
        text = current.text;
        start = current.start;
        current.range.remove();
        text.insertText(start, value);
        text.deleteText(start + value.length, current.end + value.length);
      } else {
        const cluster = next.clusters.find((c) => c.id === name);
        const lead = cluster && cluster.lead ? cluster.lead + " " : "";
        text = body.insertParagraph(0, lead + value).editAsText();
        start = lead.length;
      }
      doc.addNamedRange(
        "Autonomics_" + name,
        doc
          .newRange()
          .addElement(text, start, start + value.length - 1)
          .build(),
      );
    }
    store.setProperty(key, revision);
    doc.saveAndClose();
  } finally {
    lock.releaseLock();
  }
}

function packetFields(next) {
  if (
    next.schema !== 1 ||
    !next.id ||
    !Number.isSafeInteger(next.version) ||
    !next.clusters.length
  )
    throw Error("Invalid packet");
  const fields = {};
  for (const c of next.clusters) {
    if (c.note) throw Error("Footnotes require Writer or Word");
    if (
      !/^[a-z0-9-]+$/i.test(c.id) ||
      c.id in fields ||
      !next.fields[c.id] ||
      c.id === "bibliography"
    )
      throw Error("Invalid or duplicate field");
    fields[c.id] = next.fields[c.id];
  }
  if (!next.bibliography) throw Error("Missing bibliography");
  // Keep the bibliography in a single named range, using soft line breaks.
  fields.bibliography = next.bibliography.replace(/\r?\n/g, "\u000b");
  return fields;
}

function differences(old, next, current, digest) {
  const fields = packetFields(next);
  const keys = Object.keys(fields);
  if (!old) return Object.values(fields);
  if (
    old.id !== next.id ||
    next.version !== old.version + 1 ||
    JSON.stringify(keys) !== JSON.stringify(old.keys)
  )
    throw Error("Stale version or changed structure");
  const changes = [];
  keys.forEach((k, i) => {
    const value = current(k);
    if (digest(value) !== old.hashes[i]) throw Error("Edited field " + k);
    if (fields[k] !== value) changes.push(value + " → " + fields[k]);
  });
  return changes;
}
