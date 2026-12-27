import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

// Exercise the packaged task pane against an in-memory Office.js contract.
// This cannot establish platform support or Word's persistence behavior.
export async function exerciseTaskPane(browser, backend) {
  const tab = await browser.newPage();
  tab.setDefaultTimeout(6500);
  const errors = [];
  tab.on("pageerror", (e) => errors.push(e.message));
  await tab.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/api/v1/bib/")) {
      const headers = { ...route.request().headers() };
      assert.equal(headers.authorization, "Bearer synthetic");
      delete headers.authorization;
      const response = await route.fetch({
        url: backend + path + new URL(route.request().url()).search,
        headers,
      });
      return route.fulfill({ response });
    }
    const file = path.split("/").pop();
    if (!["word-entry.js", "word-entry.css", "taskpane.html"].includes(file))
      return route.fulfill({ body: "" });
    return route.fulfill({
      contentType: file.endsWith("js")
        ? "text/javascript"
        : file.endsWith("css")
          ? "text/css"
          : "text/html",
      body: readFileSync("../writing/dist/word/" + file),
    });
  });
  await tab.addInitScript(() => {
    const rows = [];
    const range = {
      compareLocationWith: () => ({ value: "Before" }),
      getRange: () => range,
      insertContentControl() {
        const control = {
          id: rows.length + 1,
          text: "",
          getRange: () => range,
          insertText(value) {
            this.text = value;
          },
          delete() {
            rows.splice(rows.indexOf(this), 1);
          },
        };
        rows.push(control);
        return control;
      },
    };
    const parts = [];
    window.fixture = { rows, parts, body: "" };
    const document = {
      getSelection: () => range,
      body: {
        getRange: () => ({
          expandTo: () => ({ load: () => ({ text: window.fixture.body }) }),
        }),
        load() {
          return this;
        },
        get text() {
          return window.fixture.body;
        },
        contentControls: { load: () => ({ items: rows }) },
        footnotes: { load: () => ({ items: [] }) },
        insertParagraph: () => range,
      },
      customXmlParts: {
        getByNamespace: () => ({ load: () => ({ items: parts }) }),
        add(value) {
          parts.push({
            value,
            getXml() {
              return { value: this.value };
            },
            setXml(text) {
              this.value = text;
            },
          });
        },
      },
    };
    window.Word = { run: (fn) => fn({ document, sync: async () => {} }) };
    window.Office = {
      onReady: (fn) => fn({ host: "Word" }),
      HostType: { Word: "Word" },
      FileType: { Compressed: "compressed" },
      AsyncResultStatus: { Succeeded: "ok" },
      context: {
        requirements: { isSetSupported: () => true },
        document: {
          getFileAsync: (type, opts, done) =>
            done({
              status: "ok",
              value: { size: 0, sliceCount: 0, closeAsync() {} },
            }),
        },
      },
    };
  });
  try {
    await tab.goto("https://localhost:3443/writing/taskpane.html");
    const click = (name) => tab.getByRole("button", { name }).click();
    await tab.locator("input[type=password]").fill("synthetic");
    await click(/Connect/);
    await tab.getByPlaceholder(/Search/).fill("Alpha");
    await click(/Search/);
    await click(/Alpha/);
    await click(/Review/);
    await click(/Cancel/);
    assert.equal(await tab.evaluate(() => fixture.rows.length), 0);
    await click(/Review/);
    await tab.getByRole("button", { name: /Apply/ }).waitFor();
    await tab.evaluate(() => (fixture.body = "outside change"));
    await click(/Apply/);
    await tab.getByText(/Preview again/).waitFor();
    assert.equal(await tab.evaluate(() => fixture.rows.length), 0);
    await click(/Review/);
    await click(/Apply/);
    await tab.waitForFunction(() => fixture.rows.length === 2);
    const xml = await tab.evaluate(() => fixture.parts[0].value);
    assert.ok(xml.includes("Alpha") && !xml.includes("synthetic"));
    await click(/Review/);
    await tab.getByText(/No changes/).waitFor();
    await click(/Cancel/);
    await tab.getByLabel("locator", { exact: true }).fill("72");
    await click(/Review/);
    await click(/Apply/);
    await tab.waitForFunction(() => fixture.rows[0].text.includes("72"));
    await click(/Disconnect/);
    await tab.locator("input[type=password]").fill("synthetic");
    await click(/Connect/);
    await tab.getByText(/#1 .*72/).waitFor();
    await click(/Remove/);
    await click(/Review/);
    await click(/Apply/);
    await tab.waitForFunction(
      () => fixture.rows.length === 1 && fixture.rows[0].text === "",
    );
    assert.deepEqual(errors, []);
    console.log("Packaged Word task pane passed on mock Office.js");
  } catch (e) {
    console.log(errors, (await tab.locator("body").innerText()).slice(-400));
    throw e;
  } finally {
    await tab.close();
  }
}
