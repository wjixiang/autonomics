import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const log = (event) => appendFileSync(".lsp-test-events", JSON.stringify(event) + "\n");
const documents = new Map();
const mathUri = pathToFileURL(resolve("src/math.rs")).href;
let configurationReceived = false;
const requests = [];
let pendingDefinition;

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
}

function definition({ id, params }) {
  const text = documents.get(params.textDocument.uri);
  assert(text, "definition should receive the saved document before the query");
  const line = text.split("\n")[params.position.line];
  const start = line.indexOf("double");
  const position = params.position.character;
  if (start < 0 || position < start || position >= start + "double".length) {
    send({ id, result: null });
    return;
  }
  log({ method: "definition", line: params.position.line, character: position });
  const selection = { start: { line: 2, character: 7 }, end: { line: 2, character: 13 } };
  const result = [
    { targetUri: mathUri, targetRange: selection, targetSelectionRange: selection },
    { targetUri: mathUri, targetRange: selection, targetSelectionRange: selection },
    { targetUri: pathToFileURL(resolve("../outside.rs")).href, targetRange: selection, targetSelectionRange: selection },
  ];
  if (position === start + 1) {
    pendingDefinition = { id, result };
  } else {
    send({ id, result });
    if (pendingDefinition) {
      send(pendingDefinition);
      pendingDefinition = undefined;
    }
  }
}

function handle(message) {
  const { id, method, params, result } = message;
  switch (method) {
    case "initialize":
      log({ method, pid: process.pid });
      assert.deepEqual(params.capabilities.general.positionEncodings, ["utf-16"]);
      assert.equal(params.rootUri.replace(/\/$/, ""), pathToFileURL(process.cwd()).href);
      send({ id, result: { capabilities: { definitionProvider: true, textDocumentSync: { openClose: true, change: 2 } } } });
      break;
    case "initialized":
      send({ id: "settings", method: "workspace/configuration", params: {
        items: [{ section: "rust-analyzer" }, { section: "rust-analyzer.checkOnSave" }],
      } });
      break;
    case "textDocument/didOpen":
      assert(!documents.has(params.textDocument.uri));
      assert.equal(params.textDocument.languageId, "rust");
      documents.set(params.textDocument.uri, params.textDocument.text);
      break;
    case "textDocument/didClose":
      documents.delete(params.textDocument.uri);
      break;
    case "textDocument/didChange": {
      const lines = documents.get(params.textDocument.uri).split("\n");
      assert.deepEqual(params.contentChanges[0].range, {
        start: { line: 0, character: 0 },
        end: { line: lines.length - 1, character: lines.at(-1).length },
      });
      documents.set(params.textDocument.uri, params.contentChanges[0].text);
      break;
    }
    case "textDocument/definition":
      if (configurationReceived) definition(message);
      else requests.push(message);
      break;
    case "shutdown":
      log({ method });
      send({ id, result: null });
      break;
    case "exit":
      log({ method });
      process.exit(0);
      break;
    default:
      if (id === "settings") {
        assert.equal(result[0].checkOnSave, false);
        assert.equal(result[1], false);
        configurationReceived = true;
        requests.splice(0).forEach(definition);
      }
  }
}

let unread = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  unread = Buffer.concat([unread, chunk]);
  while (true) {
    const end = unread.indexOf("\r\n\r\n");
    if (end < 0) break;
    const length = Number(/Content-Length:\s*(\d+)/i.exec(unread.subarray(0, end).toString())[1]);
    if (unread.length < end + 4 + length) break;
    const body = unread.subarray(end + 4, end + 4 + length);
    unread = unread.subarray(end + 4 + length);
    handle(JSON.parse(body.toString()));
  }
});
