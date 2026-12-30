import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { wikiDemoRuntime } from "./scripts/wiki-demo-runtime.ts";

const currentState = path.join(os.homedir(), ".scifleet");
const legacyState = path.join(os.homedir(), ".autonomics");
const stateDir = process.env.SCIFLEET_STATE_DIR || process.env.AUTONOMICS_STATE_DIR ||
  (!fs.existsSync(currentState) && fs.existsSync(legacyState) ? legacyState : currentState);

function gatewayAddress(): string {
  const address = process.env.SCIFLEET_HTTP_API_ADDR ?? process.env.AUTONOMICS_HTTP_API_ADDR;
  if (address) return address;
  try {
    return fs.readFileSync(path.join(stateDir, "gateway.addr"), "utf8").trim();
  } catch {
    return "127.0.0.1:8765";
  }
}

const gatewayTarget = new URL(`http://${gatewayAddress()}`);
if (gatewayTarget.hostname === "0.0.0.0") gatewayTarget.hostname = "127.0.0.1";
if (gatewayTarget.hostname === "[::]") gatewayTarget.hostname = "[::1]";

function devGatewayToken(): string {
  const token = process.env.SCIFLEET_HTTP_API_TOKEN ?? process.env.AUTONOMICS_HTTP_API_TOKEN;
  if (token) return token;
  try {
    return fs
      .readFileSync(path.join(stateDir, "gateway.token"), "utf8")
      .trim();
  } catch {
    return "";
  }
}

const gatewayToken = devGatewayToken();

export default defineConfig({
  plugins: [react(), tailwindcss(), wikiDemoRuntime(import.meta.dirname), {
    // office-engine 0.23.1 treats formatting a selection as deleting and
    // re-inserting its text. Leave these operations to word-revisions.ts.
    name: "word-format-revisions",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes("/@p10node/office-engine/dist/") || !code.includes("// src/react/docx/DocxEditor.ts")) return;
      // Only skip the text tracker if the text itself is unchanged. Enter
      // over selected text must still record the deleted selection.
      const call = /if \(this\.tracking && [^\n]+\) \{\s*let \w+ = \w+\((\w+), (\w+),/;
      if (!call.test(code)) this.error("Check Word revision support after upgrading office-engine");
      // After keyboard navigation, the cached caret can still point at the
      // start of a paragraph. Use the same live selection as the edit itself.
      const caret = "this.input.caret, {";
      if (code.split(caret).length !== 2) this.error("Check the Word tracking selection after upgrading office-engine");
      // The public controller lacks paragraph and review commands. Keep a
      // document-scoped handle to the editor that owns the native undo stack.
      const init = /this\.client = (\w+), this\.st = \w+, this\.changed = \w+, this\.input = new \w+\(this\);/;
      if (!init.test(code)) this.error("Check the Word editor constructor after upgrading office-engine");
      return code.replace(init, "$& $1.wordEditor = this;").replace(caret, "this.input.sel() ?? this.input.caret, {").replace(call, (match, before, after) => {
        const text = (paras: string) => `${paras}.map(p => p.runs.map(r => r.t === "text" ? r.text : "").join("")).join("")`;
        return match.replace("this.tracking &&", `this.tracking && ${text(before)} !== ${text(after)} &&`);
      });
    },
  }, {
    name: "local-pdf-ocr",
    apply: "build",
    buildStart() {
      this.emitFile({type:"asset",fileName:"assets/ocr/eng.traineddata.gz",
        source:fs.readFileSync(path.join(import.meta.dirname,"node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"))});
    },
  }, {
    name: "zotero-reader-notice",
    generateBundle(_options, bundle) {
      // Preserve attribution after the minifier has processed the generated SDT
      // module. Complete corresponding sources/notices ship in the runtime.
      for (const output of Object.values(bundle)) {
        if (output.type === "chunk" && Object.keys(output.modules).some(id => id.endsWith("/csv-byte-index.ts"))) {
          const notices = [
            "src/features/reader/table-preview/ORCA-LICENSE",
            "node_modules/@tanstack/react-virtual/LICENSE",
            "node_modules/@tanstack/virtual-core/LICENSE",
          ].map(file => fs.readFileSync(path.resolve(import.meta.dirname, file), "utf8"));
          output.code = `/*! Table preview notices\n${notices.join("\n\n")}\n*/\n` + output.code;
        }
        if (output.type === "chunk" && Object.keys(output.modules).some(id => id.endsWith("zotero-sdt.generated.js"))) {
          output.code = "/*! Zotero Reader semantic components: AGPL-3.0. Copyright Corporation for Digital Scholarship. Corresponding sources, revisions and notices: tools/zotero-extractor/ (included in release runtimes). */\n" + output.code;
        }
        if (output.type === "chunk" && Object.keys(output.modules).some(id => id.includes("/monaco-editor/"))) {
          const license = fs.readFileSync(path.resolve(import.meta.dirname, "node_modules/monaco-editor/LICENSE"), "utf8");
          output.code = `/*!\n${license}\n*/\n` + output.code;
        }
      }
    },
  }],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  optimizeDeps: { include: ["sucrase"], exclude: ["@p10node/office-engine"] },
  clearScreen: false,
  server: {
    allowedHosts: true,
    strictPort: true,
    proxy: {
      "/api": {
        target: gatewayTarget.origin,
        changeOrigin: true,
        // The browser dev page does not have the daemon-written token file.
        // Keep the secret in Node and attach it only to proxied API requests.
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq) => {
            if (gatewayToken) {
              proxyReq.setHeader("Authorization", `Bearer ${gatewayToken}`);
            }
          });
        },
      },
    },
  },
  build: {
    target: "es2022",
    manifest: true,
    rolldownOptions: {
      output: {
        // Extensionless PDF font licenses must survive Windows extraction.
        assetFileNames: ({ names }) => names.some(name => path.extname(name))
          ? "assets/[name]-[hash][extname]"
          : "assets/[name]-[hash].txt",
      },
    },
  },
});
