import { build } from "esbuild";
import { cp } from "node:fs/promises";
const outdir = "../writing/dist/word";
await build({
  entryPoints: ["src/features/bibliography/writing/word-entry.tsx"],
  bundle: true,
  format: "iife",
  target: "es2022",
  outdir,
  minify: true,
  jsx: "automatic",
  loader: { ".csl": "text", ".xml": "text" },
  define: { "process.env.NODE_ENV": '"production"' },
});
await cp("../writing/word", outdir, { recursive: true });
await cp("src/features/bibliography/csl", outdir + "/csl", { recursive: true });
