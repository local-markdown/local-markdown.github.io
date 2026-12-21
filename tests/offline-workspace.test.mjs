import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync(new URL("../local-markdown-offline-test.html", import.meta.url), "utf8");
function extract(name) {
  const start = new RegExp(`^      (?:async )?function ${name}\\(`, "m").exec(html)?.index;
  assert.notEqual(start, undefined, `Missing ${name}`);
  return html.slice(start, html.indexOf("\n      }", start) + "\n      }".length);
}

const runtime = new Function("session", `
  const example = { id: "example" }, welcome = { id: "welcome" };
  const document = { documentElement: { dataset: { theme: "solarized-light" } } };
  const themeNames = { "solarized-light": "Solarized Light" };
  const appElement = { dataset: { sidebar: "open" } }, codeMirrorOutline = { hidden: false };
  const preferredSidebarWidth = 250, preferredEditorWidth = 800;
  const attachmentBlockStart = "<!-- LocalMarkdown attachments:v1";
  const markdownFilePattern = /\\.(?:md|markdown)$/i;
  let id = 0;
  const createId = () => "file-" + ++id;
  ${["normalizedFileTags", "parseStoredMarkdown", "createWorkspaceStore", "validWorkspace",
    "workspaceSnapshot", "directoryForFile", "prepareFolder"].map(extract).join("\n")}
  return { validWorkspace, workspaceSnapshot, directoryForFile, prepareFolder };
`);

function folder(entries) {
  const files = new Map(Object.entries(entries).map(([name, text]) => [name, {
    kind: text === null ? "directory" : "file", name,
    async getFile() { return { text: async () => text, lastModified: 42 }; },
    async isSameEntry(other) { return other === this; }
  }]));
  return {
    name: "Notes", entries: () => files.entries(),
    async getFileHandle(name, options) {
      assert.ok(!options?.create, "opening a workspace must never create files");
      if (!files.has(name)) throw new DOMException("Missing", "NotFoundError");
      return files.get(name);
    }
  };
}

async function fixture() {
  const dir = folder({ "Note.md": "Disk" });
  const note = { id: "note", name: "Note.md", handle: await dir.getFileHandle("Note.md"),
    directoryHandle: dir, text: "Private changes", dirty: true, attachments: [{ data: "Private image" }],
    createdAt: 12, tags: ["green"] };
  const session = { defaultDirectoryHandle: dir, activeId: note.id, files: [note],
    nextUntitledNumber: 4, fileSort: { by: "name", order: "desc" },
    sidebar: { sections: [{ id: "topic", name: "Work", collapsed: true, fileIds: [note.id] }],
      ungroupedFileIds: ["example"] } };
  return { dir, session, ...runtime(session) };
}

test("only verified direct children enter metadata, without note content or unsaved drafts", async () => {
  const { dir, session, directoryForFile, workspaceSnapshot, validWorkspace } = await fixture();
  const outside = { name: "Note.md" };
  const inside = session.files[0].handle;
  assert.equal(await directoryForFile(inside), dir);
  assert.equal(await directoryForFile(outside), null);
  dir.resolve = async handle => handle === inside ? ["Note.md"] : ["subfolder", "Note.md"];
  assert.equal(await directoryForFile(inside), dir);
  assert.equal(await directoryForFile(outside), null);
  session.files.push({ id: "external", name: outside.name, handle: outside,
    directoryHandle: await directoryForFile(outside) },
    { id: "draft", name: "Draft.md", directoryHandle: dir, handle: null });
  session.sidebar.sections[0].fileIds.push("external");
  session.sidebar.ungroupedFileIds.push("draft");
  session.activeId = "external";
  const value = workspaceSnapshot();
  assert.equal(validWorkspace(value), true);
  assert.equal(value.activeId, "note");
  assert.deepEqual(value.sidebar.sections[0].fileIds, ["note"]);
  assert.deepEqual(value.sidebar.ungroupedFileIds, ["example"]);
  assert.doesNotMatch(JSON.stringify(value), /Private|attachments|handle|draft|external/i);
  assert.deepEqual(value.preferences, { theme: "solarized-light", sidebarOpen: true,
    sidebarWidth: 250, editorWidth: 800, outlineOpen: true });
});

test("rejects paths, malformed fields and inconsistent sidebar references", async () => {
  const { workspaceSnapshot, validWorkspace } = await fixture();
  for (const change of [
    v => { v.files[0].name = "../Note.md"; }, v => { v.files[0].name = "sub\\Note.md"; },
    v => { v.files[0].name = "other.json"; }, v => { v.files[0].id = "example"; },
    v => { v.files[0].tags = ["red", "red"]; }, v => { v.activeId = "unknown"; },
    v => { v.preferences = null; }, v => { v.sidebar.sections[0].collapsed = "no"; },
    v => v.sidebar.ungroupedFileIds.push("note"), v => v.sidebar.sections[0].fileIds.pop()
  ]) {
    const value = workspaceSnapshot();
    change(value);
    assert.equal(validWorkspace(value), false, String(change));
  }
});

test("missing metadata discovers Markdown, but an explicitly empty workspace stays empty", async () => {
  const { workspaceSnapshot } = await fixture();
  const { prepareFolder } = runtime({ files: [] });
  const entries = { "Note.md": "Body", "Other.MARKDOWN": "More", "skip.md": null, "list.txt": "" };
  const fresh = await prepareFolder(folder(entries));
  assert.equal(fresh.current.source, "empty");
  assert.deepEqual(fresh.files.map(file => file.name), ["Note.md", "Other.MARKDOWN"]);
  const closed = workspaceSnapshot();
  closed.files = [];
  closed.sidebar.sections[0].fileIds = [];
  closed.activeId = "example";
  const reopened = await prepareFolder(folder({ ...entries, ".local-markdown.json": JSON.stringify(closed) }));
  assert.equal(reopened.current.source, "primary");
  assert.deepEqual(reopened.files, []);
});

test("backup restores layout while current Markdown and attachments come only from disk", async () => {
  const { workspaceSnapshot } = await fixture();
  const value = workspaceSnapshot();
  const { prepareFolder } = runtime({ files: [] });
  const attachment = { id: "art", type: "image/png", data: "YWJj" };
  const manifest = JSON.stringify({ version: 1, attachments: [attachment] });
  const entries = { ".local-markdown.json": "{", ".local-markdown.backup.json": JSON.stringify(value) };
  const restored = await prepareFolder(folder({ ...entries,
    "Note.md": `New on disk\n\n<!-- LocalMarkdown attachments:v1\n${manifest}\n-->`, "Closed.md": "" }));
  assert.equal(restored.current.source, "backup");
  assert.deepEqual(restored.value, value);
  assert.equal(restored.files.length, 1);
  const [file] = restored.files;
  assert.equal(file.text, "New on disk");
  assert.equal(file.attachments.get("art").data, attachment.data);
  assert.deepEqual(file.tags, ["green"]);
  assert.equal(file.editedAt, 42);
  assert.equal(file.dirty, false);
  assert.deepEqual((await prepareFolder(folder(entries))).files, []);
});

test("an unreadable note leaves the rest usable without pruning the saved layout", async () => {
  const { prepareFolder } = runtime({ files: [] });
  const dir = folder({ "Offline.md": "Unavailable", "Ready.md": "Available" });
  (await dir.getFileHandle("Offline.md")).getFile = async () => {
    throw new DOMException("Can't read", "NotReadableError");
  };
  const { files, current } = await prepareFolder(dir);
  assert.deepEqual(files.map(file => file.name), ["Ready.md"]);
  assert.equal(current.readOnly, true);
});
