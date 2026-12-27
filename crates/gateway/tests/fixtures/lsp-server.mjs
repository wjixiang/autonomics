import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const log = (event) => appendFileSync(".lsp-test-events", JSON.stringify(event) + "\n");
const documents = new Map();
const mathUri = pathToFileURL(resolve("src/math.rs")).href;
const outside = pathToFileURL(resolve("../outside.rs")).href;
const pull = process.argv.includes("--pull");
const mathRange = { start: { line: 2, character: 7 }, end: { line: 2, character: 13 } };
const mathUse = { start: { line: 3, character: 33 }, end: { line: 3, character: 39 } };
const location = (uri, range) => ({ uri, range });
let configurationReceived = false;
const requests = [];
let pendingDefinition;

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
}

function definition({ id, params }) {
  const text = documents.get(params.textDocument.uri)?.text;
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
    { targetUri: outside, targetRange: selection, targetSelectionRange: selection },
  ];
  if (position === start + 1 && params.textDocument.uri !== mathUri) {
    pendingDefinition = { id, result };
  } else {
    send({ id, result });
    if (pendingDefinition) {
      send(pendingDefinition);
      pendingDefinition = undefined;
    }
  }
}

function symbolRange(document) {
  const lines = document.text.split("\n");
  const line = lines.findIndex((text) => text.includes("double"));
  const character = lines[line]?.indexOf("double") ?? 0;
  return line < 0 ? { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
    : { start: { line, character }, end: { line, character: character + 6 } };
}

function issues(document) {
  if (document.text.includes("// fixed")) return [];
  const range = symbolRange(document);
  return [{
    range,
    message: "Fixture error in saved code",
    severity: 1,
    source: "fixture",
    code: "test-error",
    relatedInformation: [
      { location: location(mathUri, mathRange), message: "Symbol declared here" },
      { location: location(outside, mathRange), message: "Outside source" },
    ],
  }, { range, message: "Fixture warning", severity: 2, source: "fixture" }];
}

function publish(uri, document, version = document.version) {
  if (pull || uri.endsWith("/waiting.rs")) return;
  const params = { uri, diagnostics: issues(document) };
  if (!uri.endsWith("/unversioned.rs")) params.version = version;
  if (documents.get(uri)?.version !== document.version) return;
  send({ method: "textDocument/publishDiagnostics", params });
}

function handle(message) {
  const { id, method, params, result } = message;
  switch (method) {
    case "initialize":
      log({ method, pid: process.pid, options: params.initializationOptions });
      assert.deepEqual(params.capabilities.general.positionEncodings, ["utf-16"]);
      assert.equal(params.capabilities.textDocument.publishDiagnostics.versionSupport, true);
      assert.equal(params.capabilities.workspace.diagnostics.refreshSupport, true);
      assert.equal(params.rootUri.replace(/\/$/, ""), pathToFileURL(process.cwd()).href);
      send({ id, result: { capabilities: {
        definitionProvider: true,
        hoverProvider: true,
        referencesProvider: true,
        documentSymbolProvider: true,
        workspaceSymbolProvider: true,
        completionProvider: { triggerCharacters: ["."] },
        textDocumentSync: { openClose: true, change: 2, save: { includeText: true } },
        diagnosticProvider: pull ? { identifier: "fixture", interFileDependencies: true, workspaceDiagnostics: false } : undefined,
      } } });
      break;
    case "initialized":
      send({ id: "settings", method: "workspace/configuration", params: {
        items: [{ section: "rust-analyzer" }, { section: "rust-analyzer.checkOnSave" }],
      } });
      break;
    case "textDocument/didOpen":
      assert(!documents.has(params.textDocument.uri));
      const { uri, languageId } = params.textDocument;
      assert.equal(languageId, uri.endsWith(".tsx") ? "typescriptreact" : uri.endsWith(".ts") ? "typescript" : "rust");
      log({ method: "open", languageId, pid: process.pid });
      documents.set(params.textDocument.uri, params.textDocument);
      setTimeout(() => publish(params.textDocument.uri, params.textDocument), 120);
      break;
    case "textDocument/didClose":
      documents.delete(params.textDocument.uri);
      break;
    case "textDocument/didChange": {
      const previous = documents.get(params.textDocument.uri);
      const lines = previous.text.split("\n");
      assert.deepEqual(params.contentChanges[0].range, {
        start: { line: 0, character: 0 },
        end: { line: lines.length - 1, character: lines.at(-1).length },
      });
      const next = { ...params.textDocument, text: params.contentChanges[0].text };
      documents.set(next.uri, next);
      if (!pull) {
        send({ method: "textDocument/publishDiagnostics", params: {
          uri: next.uri, version: previous.version, diagnostics: issues(previous),
        } });
      }
      setTimeout(() => publish(next.uri, next), 120);
      break;
    }
    case "textDocument/definition":
      if (configurationReceived) definition(message);
      else requests.push(message);
      break;
    case "textDocument/didSave":
      assert.equal(params.text, documents.get(params.textDocument.uri).text);
      log({ method: "save" });
      break;
    case "textDocument/hover": {
      const document = documents.get(params.textDocument.uri);
      if (existsSync(".lsp-test-crash") || existsSync(".lsp-test-crash-always")) {
        if (existsSync(".lsp-test-crash")) unlinkSync(".lsp-test-crash");
        log({ method: "crash", pid: process.pid });
        process.exit(1);
      }
      const range = symbolRange(document);
      const math = documents.get(mathUri)?.text ?? readFileSync("src/math.rs", "utf8");
      const marker = math.match(/\/\/ view: ([a-z]+)/)?.[1];
      send({ id, result: {
        contents: { kind: "markdown", value: "```rust\nfn double(n: i32) -> i32\n```\n\n[Double a number](https://example.test/docs)." + (marker ? ` View: ${marker}.` : "") },
        range,
      } });
      break;
    }
    case "textDocument/references": {
      const uri = params.textDocument.uri;
      const use = location(uri, symbolRange(documents.get(uri)));
      const references = [use, use, location(outside, mathRange), location(mathUri, mathUse)];
      if (params.context.includeDeclaration) {
        references.push(location(mathUri, mathRange));
      }
      send({ id, result: references });
      break;
    }
    case "textDocument/documentSymbol": {
      const range = symbolRange(documents.get(params.textDocument.uri));
      send({ id, result: [{ name: "main", kind: 12, range, selectionRange: range, children: [
        { name: "double", kind: 12, range, selectionRange: range },
      ] }] });
      break;
    }
    case "workspace/symbol":
      send({ id, result: "double".includes(params.query) ? [
        { name: "double", kind: 12, location: location(mathUri, mathRange) },
        { name: "double_outside", kind: 12, location: location(outside, mathRange) },
      ] : [] });
      break;
    case "textDocument/completion": {
      const { line, character } = params.position;
      const prefix = documents.get(params.textDocument.uri).text.split("\n")[line]
        .slice(0, character).match(/\w+$/)?.[0] ?? "";
      const start = { line, character: character - prefix.length };
      log({ method: "completion", position: params.position });
      send({ id, result: { isIncomplete: false, items: [{
        label: "double_test",
        kind: 3,
        textEdit: { range: { start, end: params.position }, newText: "double_test()" },
        documentation: { kind: "markdown", value: "A fixture completion." },
      }] } });
      break;
    }
    case "textDocument/diagnostic":
      assert.equal(params.identifier, "fixture");
      log({ method: "diagnostic", uri: params.textDocument.uri });
      send({ id, result: { kind: "full", items: issues(documents.get(params.textDocument.uri)) } });
      break;
    case "shutdown":
      log({ method, pid: process.pid });
      send({ id, result: null });
      break;
    case "exit":
      log({ method, pid: process.pid });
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
