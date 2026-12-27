import { build } from "esbuild";
import { createHash } from "node:crypto";
import { copyFile, readFile, writeFile } from "node:fs/promises";
const src = "src/features/bibliography/replica/",
  outdir = "public/assets/replica/";
await build({
  entryPoints: [src + "mobile.tsx"],
  outdir,
  bundle: true,
  minify: true,
  jsx: "automatic",
  format: "esm",
  target: "es2022",
  define: { "process.env.NODE_ENV": '"production"' },
});
await copyFile(src + "index.html", outdir + "index.html");
await copyFile(
  "node_modules/pdfjs-dist/build/pdf.worker.min.mjs",
  outdir + "pdf.worker.min.mjs",
);
const hash = createHash("sha256");
for (const file of [
  "mobile.js",
  "mobile.css",
  "index.html",
  "pdf.worker.min.mjs",
])
  hash.update(await readFile(outdir + file));
await writeFile(
  outdir + "worker.js",
  (await readFile(src + "worker.js", "utf8")).replace(
    "VERSION",
    hash.digest("hex").slice(0, 16),
  ),
);
