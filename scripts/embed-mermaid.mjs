// Pass the directory of an unpacked Mermaid npm release. The standalone bundle
// includes all diagram types and third-party notices, with no imports at runtime.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const directory = process.argv[2];
if (!directory) throw new Error("Usage: node scripts/embed-mermaid.mjs <mermaid package directory>");
const { name, version } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
if (name !== "mermaid") throw new Error("Expected the mermaid npm package");
const license = readFileSync(join(directory, "LICENSE"), "utf8").trim();
const renderer = readFileSync(join(directory, "dist/mermaid.min.js"));
const payload = gzipSync(renderer, { level: 9 }).toString("base64");
const file = new URL("../local-markdown.html", import.meta.url);
const html = readFileSync(file, "utf8");
const start = "  <!-- BEGIN bundled Mermaid -->";
const end = "  <!-- END bundled Mermaid -->";
const from = html.indexOf(start);
const to = html.indexOf(end);
if (from < 0 || to < from || license.includes("-->")) throw new Error("Invalid bundle boundaries");
const section = [
  start,
  `  <!-- Mermaid ${version}, dist/mermaid.min.js\n${license}\n  -->`,
  '  <script id="LocalMarkdown-mermaid-bundle" type="application/octet-stream">',
  payload,
  "  </script>",
  end
].join("\n");
writeFileSync(file, html.slice(0, from) + section + html.slice(to + end.length));
