import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync(new URL("../local-markdown.html", import.meta.url), "utf8");
function extract(name) {
  const start = new RegExp(`^      (?:async )?function ${name}\\(`, "m").exec(html)?.index;
  assert.notEqual(start, undefined, `Missing ${name}`);
  return html.slice(start, html.indexOf("\n      }", start) + "\n      }".length);
}

// Use the real startup, permission and menu logic. Substitute the picker, disk
// and cache so we can pause each step independently of the browser.
const runtime = new Function("window", "folderMemory", "prepareFolder", `
  const startupRestore = new AbortController();
  const appElement = {}, session = {}, workspaceName = {}, defaultFolderLabel = {};
  const workspaceButton = {}, defaultFolderButton = {}, changeDefaultFolderButton = {}, forgetFolderButton = {};
  let workspace = null, rememberedFolder = null;
  const finishFolderEdits = async () => true;
  const updateStatus = message => { session.message = message; };
  const showWorkspaceStatus = text => { workspaceButton.text = text; };
  const activeFile = () => ({ dirty: false });
  function installFolder(directory) {
    workspace = { directory };
    session.defaultDirectoryHandle = directory;
  }
  ${["handlePermission", "renderDefaultFolder", "restoreLastFolder", "rememberFolder", "forgetFolder",
    "setFolderControlsDisabled", "chooseDefaultFolder"].map(extract).join("\n")}
  return { restoreLastFolder, chooseDefaultFolder, forgetFolder, session, workspaceName,
    defaultFolderLabel, workspaceButton, changeDefaultFolderButton, forgetFolderButton };
`);

function fixture(permission, answer = "granted") {
  const window = new EventTarget();
  const calls = [];
  const folder = {
    name: "Notes",
    async queryPermission({ mode }) { calls.push("query " + mode); return permission; },
    async requestPermission({ mode }) { calls.push("request " + mode); return answer; }
  };
  const other = { ...folder, name: "Other", queryPermission: async () => "granted" };
  window.showDirectoryPicker = async () => { calls.push("picker"); return other; };
  const memory = {
    async read() { return folder; },
    async write(value) { calls.push(value ? "remember " + value.name : "forget"); return true; }
  };
  const prepare = async directory => {
    calls.push("read " + directory.name);
    if (directory === folder) await folder.onRead?.();
    return directory;
  };
  return { ...runtime(window, memory, prepare), window, calls, folder, other, memory };
}

test("startup reopens an authorized folder without a picker, permission prompt or cache write", async () => {
  const app = fixture("granted");
  await app.restoreLastFolder();
  assert.deepEqual(app.calls, ["query readwrite", "read Notes"]);
  assert.equal(app.session.defaultDirectoryHandle, app.folder);
  assert.equal(app.defaultFolderLabel.textContent, "Change folder…");
  await app.forgetFolder();
  assert.equal(app.calls.at(-1), "forget");
  assert.equal(app.session.defaultDirectoryHandle, app.folder);
  assert.equal(app.forgetFolderButton.hidden, true);
});

test("a pending folder stays inactive until the user reconnects or chooses another one", async () => {
  for (const chooseNew of [false, true]) {
    const app = fixture("prompt");
    await app.restoreLastFolder();
    assert.deepEqual(app.calls, ["query readwrite"]);
    assert.equal(app.session.defaultDirectoryHandle, undefined);
    assert.equal(app.workspaceName.textContent, "Notes");
    assert.equal(app.workspaceButton.text, "Reconnect folder…");
    assert.equal(app.changeDefaultFolderButton.hidden, false);
    await app.chooseDefaultFolder({ chooseNew });
    assert.deepEqual(app.calls.slice(1), chooseNew
      ? ["picker", "read Other", "remember Other"] : ["request readwrite", "read Notes"]);
    assert.equal(app.session.defaultDirectoryHandle, chooseNew ? app.other : app.folder);
  }
});

test("denied, revoked and missing folders fall back to manual selection without loading notes", async () => {
  for (const permission of ["denied", "prompt", "granted"]) {
    const app = fixture(permission, "denied");
    app.folder.onRead = () => { throw new DOMException("Moved", "NotFoundError"); };
    await app.restoreLastFolder();
    if (permission === "prompt") await app.chooseDefaultFolder();
    assert.equal(app.defaultFolderLabel.textContent, "Open folder…");
    assert.equal(app.session.defaultDirectoryHandle, undefined);
    assert.equal(app.calls.includes("read Notes"), permission === "granted");
    await app.chooseDefaultFolder();
    assert.equal(app.session.defaultDirectoryHandle, app.other);
  }
});

test("user input cancels startup during a slow cache lookup, permission check or disk read", async () => {
  for (const step of ["lookup", "permission", "disk"]) {
    const app = fixture("granted");
    const interrupt = () => app.window.dispatchEvent(new Event("input"));
    if (step === "lookup") app.memory.read = async () => { interrupt(); return app.folder; };
    if (step === "permission") app.folder.queryPermission = async () => { interrupt(); return "granted"; };
    if (step === "disk") app.folder.onRead = interrupt;
    await app.restoreLastFolder();
    assert.equal(app.session.defaultDirectoryHandle, undefined);
    assert.equal(app.calls.includes("read Notes"), step === "disk");
  }
});
