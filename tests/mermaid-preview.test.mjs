import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

for (const filename of ["local-markdown.html", "local-markdown-online.html"]) {
  describe(filename, () => {
    const source = readFileSync(new URL(`../${filename}`, import.meta.url), "utf8");

    function extractFunction(name) {
      const marker = new RegExp(`^      (?:async )?function ${name}\\(`, "m");
      const match = marker.exec(source);
      assert.ok(match, `Missing ${name}() in ${filename}`);
      const nextFunction = /^      (?:async )?function /gm;
      nextFunction.lastIndex = match.index + match[0].length;
      const next = nextFunction.exec(source);
      return source.slice(match.index, next?.index ?? source.length);
    }

    // Keep failure output small even when the HTML includes bundled libraries.
    function expectPattern(text, pattern) {
      assert.ok(pattern.test(text), `Missing ${pattern} in ${filename}`);
    }

    const markdownMermaidRenderBlocks = new Function(`
      ${extractFunction("markdownLineRecords")}
      ${extractFunction("markdownMermaidRenderBlocks")}
      return markdownMermaidRenderBlocks;
    `)();
    const livePreview = extractFunction("createCodeMirrorLivePreview");

    if (filename === "local-markdown.html") {
      test("the embedded renderer loads once and draws diagrams without a network", async () => {
        const bundle = source.match(/<script id="LocalMarkdown-mermaid-bundle"[^>]*>([^<]+)<\/script>/);
        assert.ok(bundle, "Missing offline Mermaid payload");
        const scope = {};
        let scripts = 0;
        const document = {
          getElementById(id) {
            assert.equal(id, "LocalMarkdown-mermaid-bundle");
            return { textContent: bundle[1] };
          },
          createElement(tag) {
            assert.equal(tag, "script");
            return { remove() {} };
          },
          head: {
            append(script) {
              scripts++;
              new Function("globalThis", script.textContent)(scope);
            }
          }
        };
        const load = new Function("document", "globalThis", `
          let mermaidModulePromise;
          ${extractFunction("loadMermaid")}
          return loadMermaid;
        `)(document, scope);
        assert.equal(scripts, 0);
        const [mermaid, second] = await Promise.all([load(), load()]);
        assert.equal(scripts, 1);
        assert.equal(mermaid, second);
        const { svg } = await mermaid.render("offline-test", "flowchart LR\nDraft --> Review");
        assert.match(svg, /<svg\b/);
        assert.match(svg, /Draft/);
        assert.match(svg, /Review/);
      });
    }

    test("Mermaid fences are parsed into renderable source ranges", () => {
      const markdown = [
        "Before",
        "```mermaid",
        "flowchart LR",
        "  A --> B",
        "```",
        "After"
      ].join("\n");

      const [block] = markdownMermaidRenderBlocks(markdown);

      assert.ok(block, "Missing Mermaid block");
      assert.equal(block.from, markdown.indexOf("```mermaid"));
      assert.equal(block.to, markdown.indexOf("```\nAfter") + 3);
      assert.equal(block.bodyFrom, markdown.indexOf("flowchart LR"));
      assert.equal(block.source, "flowchart LR\n  A --> B\n");
    });

    test("Mermaid language matching is case-insensitive and supports tilde fences", () => {
      const markdown = "~~~~ Mermaid title\r\ngraph TD\r\nA-->B\r\n~~~~\r\n";
      const [block] = markdownMermaidRenderBlocks(markdown);

      assert.ok(block, "Missing tilde-fenced Mermaid block");
      assert.equal(block.source, "graph TD\r\nA-->B\r\n");
      assert.equal(block.to, markdown.lastIndexOf("~~~~") + 4);
    });

    test("non-Mermaid and unclosed fences stay as ordinary code", () => {
      const markdown = [
        "```js",
        "const example = '```mermaid';",
        "```",
        "```mermaid",
        "graph TD",
        "A-->B"
      ].join("\n");

      assert.deepEqual(markdownMermaidRenderBlocks(markdown), []);
    });

    test("live preview lazy-loads Mermaid with strict rendering", () => {
      const loader = extractFunction("loadMermaid");
      if (filename === "local-markdown.html") {
        expectPattern(source, /<script\b[^>]*\bid="LocalMarkdown-mermaid-bundle"/);
        expectPattern(loader, /LocalMarkdown-mermaid-bundle/);
        assert.ok(!/\bimport\s*\(|https?:\/\//.test(loader), "Offline Mermaid must load locally");
      } else {
        expectPattern(source, /https:\/\/cdn\.jsdelivr\.net\/npm\/mermaid@/);
        expectPattern(loader, /import\(mermaidModuleUrl\)/);
      }
      expectPattern(loader, /securityLevel: "strict"/);
      expectPattern(livePreview, /class MermaidWidget extends WidgetType/);
      expectPattern(livePreview, /await loadMermaid\(\)/);
      expectPattern(livePreview, /return \[inlinePreview, tablePreview, mermaidPreview\];/);
    });

    test("rendered Mermaid diagrams expose a separate full-screen preview control", () => {
      expectPattern(source, /<dialog class="LocalMarkdown-mermaid-preview"/);
      expectPattern(livePreview, /aria-label", "Enlarge Mermaid diagram"/);
      expectPattern(livePreview,
        /expand\.addEventListener\("mousedown", event => event\.stopPropagation\(\)\)/);
      expectPattern(livePreview, /if \(diagram\) openMermaidPreview\(diagram\)/);
      expectPattern(livePreview,
        /event\.target\.closest\?\.\("\.LocalMarkdown-cm-mermaid-expand"\)/);
      expectPattern(livePreview, /wrapper\.addEventListener\("mousedown", edit\)/);
      expectPattern(extractFunction("openMermaidPreview"),
        /mermaidPreviewContent\.replaceChildren\(diagram\)/);
      expectPattern(extractFunction("closeMermaidPreview"),
        /mermaidPreviewOrigin\.prepend\(diagram\)/);
      expectPattern(source,
        /event\.key === "Escape" && mermaidPreviewDialog\.open[\s\S]*closeMermaidPreview\(\)/);
    });
  });
}
