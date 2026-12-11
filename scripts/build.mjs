import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const distDir = path.join(root, "dist");
fs.mkdirSync(distDir, { recursive: true });

// 1. Bundle UI into single self-contained HTML
const uiResult = await esbuild.build({
  entryPoints: [path.join(root, "src", "ui.js")],
  bundle: true,
  format: "esm",
  minify: true,
  write: false,
});

const rawJsCode = uiResult.outputFiles[0].text;
// Prevent literal "</script" inside bundled JS/dependencies from breaking HTML parsing
const safeJsCode = rawJsCode.replace(/<\/(script)/gi, "<\\/$1");
const template = fs.readFileSync(path.join(root, "src", "ui.html"), "utf8");
const finalHtml = template.replace(
  "<!-- INLINE_SCRIPT -->",
  () => `<script type="module">\n${safeJsCode}\n</script>`,
);
fs.writeFileSync(path.join(distDir, "app.html"), finalHtml, "utf8");

// 2. Copy server files to dist/ (keep node_modules external)
fs.copyFileSync(
  path.join(root, "src", "acp-client.mjs"),
  path.join(distDir, "acp-client.mjs"),
);
fs.copyFileSync(
  path.join(root, "src", "server.mjs"),
  path.join(distDir, "server.mjs"),
);

console.log(
  `Built dist/app.html (${Buffer.byteLength(finalHtml, "utf8")} bytes) and dist/server.mjs`,
);
