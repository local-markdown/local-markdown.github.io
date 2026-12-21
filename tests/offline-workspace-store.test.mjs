import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync(new URL("../local-markdown-offline-test.html", import.meta.url), "utf8");
function extract(name) {
  const match = new RegExp(`^      (?:async )?function ${name}\\(`, "m").exec(html);
  assert.ok(match, `Missing ${name}`);
  const end = html.indexOf("\n      }", match.index);
  assert.notEqual(end, -1);
  return html.slice(match.index, end + "\n      }".length);
}

const create = new Function("globalThis", `
  ${extract("writeText")}
  ${extract("createWorkspaceStore")}
  return createWorkspaceStore;
`);
const primary = ".local-markdown.json";
const backup = ".local-markdown.backup.json";
const snapshot = n => ({ format: "LocalMarkdown", version: 1, files: [`Note ${n}.md`] });
const valid = data => Array.isArray(data.files);
const store = (directory, navigator = {}) => create({ navigator })(directory, valid);

function mockDirectory(initial = {}) {
  const files = new Map(Object.entries(initial));
  return {
    name: "Notes", files, writes: [], aborted: [],
    async getFileHandle(name, { create = false } = {}) {
      if (this.denied === name) throw new DOMException("Denied", "NotAllowedError");
      if (!files.has(name)) {
        if (!create) throw new DOMException("Missing", "NotFoundError");
        files.set(name, "");
      }
      const directory = this;
      return {
        async getFile() {
          const text = files.get(name);
          return { text: async () => text };
        },
        async createWritable() {
          let staged;
          return {
            async write(text) { staged = text; },
            async close() {
              if (directory.fail === name) throw new Error("Disk full");
              files.set(name, staged);
              directory.writes.push(name);
            },
            async abort() { directory.aborted.push(name); }
          };
        }
      };
    }
  };
}

test("initial save creates two copies, changes rotate one generation, no-op saves preserve it", async () => {
  const d = mockDirectory({ "Unrelated.md": "# Keep" });
  const s = store(d);
  assert.deepEqual(await s.read(), { value: null, source: "empty" });
  await s.save(snapshot(1));
  assert.deepEqual(d.writes, [backup, primary]);
  assert.deepEqual(JSON.parse(d.files.get(primary)), snapshot(1));
  assert.equal(d.files.get(backup), d.files.get(primary));
  await s.save(snapshot(2));
  await s.save(snapshot(3));
  assert.deepEqual(d.writes, [backup, primary, primary, backup, primary]);
  const reloaded = store(d);
  const { source, value } = await reloaded.read();
  assert.equal(source, "primary");
  assert.deepEqual(value, snapshot(3));
  await reloaded.save(value);
  assert.equal(d.writes.length, 5);
  assert.deepEqual(JSON.parse(d.files.get(backup)), snapshot(2));
  assert.equal(d.files.get("Unrelated.md"), "# Keep");
});

test("missing, truncated and schema-invalid primaries can be repaired without replacing the good backup", async () => {
  const good = JSON.stringify(snapshot(1));
  for (const bad of [undefined, "{", '{"format":"LocalMarkdown","version":1,"files":false}']) {
    const d = mockDirectory({ [backup]: good });
    if (bad !== undefined) d.files.set(primary, bad);
    const s = store(d);
    assert.deepEqual(await s.read(), { source: "backup", value: snapshot(1) });
    await s.save(snapshot(2));
    assert.deepEqual(d.writes, [primary]);
    assert.equal(d.files.get(backup), good);
    assert.deepEqual(JSON.parse(d.files.get(primary)), snapshot(2));
  }
});

test("a missing or damaged backup is replenished even if the primary is unchanged", async () => {
  const good = JSON.stringify(snapshot(1));
  for (const initial of [{}, { [backup]: "{" }]) {
    const d = mockDirectory({ [primary]: good, ...initial });
    const s = store(d);
    await s.save((await s.read()).value);
    assert.deepEqual(d.writes, [backup]);
    assert.equal(d.files.get(backup), good);
  }
});

test("invalid pairs, unknown versions and unrelated JSON are protected against overwrites", async () => {
  const good = JSON.stringify(snapshot(1));
  const future = JSON.stringify({ ...snapshot(2), version: 2 });
  for (const initial of [
    { [primary]: "{", [backup]: "truncated" },
    { [primary]: future, [backup]: good },
    { [primary]: "{}", [backup]: good },
    { [primary]: good, [backup]: '{"anotherApp":true}' },
    { [backup]: future }
  ]) {
    const d = mockDirectory(initial);
    const s = store(d);
    const result = await s.read();
    assert.equal(result.readOnly, true);
    assert.equal(result.source, initial[primary] === good ? "primary" : initial[backup] === good ? "backup" : "invalid");
    assert.deepEqual(result.value, result.source === "invalid" ? null : snapshot(1));
    await assert.rejects(s.save(snapshot(3)), { name: "WorkspaceFormatError" });
    assert.deepEqual(Object.fromEntries(d.files), initial);
  }
});

test("a denied read and invalid new metadata cannot trigger writes", async () => {
  const d = mockDirectory();
  const s = store(d);
  await s.read();
  await assert.rejects(s.save({ ...snapshot(1), files: 0 }), { name: "WorkspaceFormatError" });
  d.denied = primary;
  await assert.rejects(s.read(), { name: "NotAllowedError" });
  await assert.rejects(s.save(snapshot(1)), { name: "WorkspaceFormatError" });
  assert.equal(d.files.size, 0);
});

test("failed commits abort safely and keep the previous primary available for retry", async () => {
  for (const failed of [backup, primary]) {
    for (const initial of [{}, { [primary]: JSON.stringify(snapshot(1)), [backup]: JSON.stringify(snapshot(0)) }]) {
      const d = mockDirectory(initial);
      const s = store(d);
      await s.read();
      d.fail = failed;
      await assert.rejects(s.save(snapshot(2)), /Disk full/);
      assert.deepEqual(d.aborted, [failed]);
      assert.equal(d.files.get(primary) || undefined, initial[primary]);
      if (failed === primary) assert.deepEqual(JSON.parse(d.files.get(backup)), snapshot(initial[primary] ? 1 : 2));
      d.fail = null;
      await s.save(snapshot(2));
      assert.deepEqual(JSON.parse(d.files.get(primary)), snapshot(2));
    }
  }
});

test("serialized saves capture edits at call time even if Web Locks are denied", async () => {
  const d = mockDirectory();
  const s = store(d, { locks: { async request() { throw new DOMException("Denied", "SecurityError"); } } });
  await s.read();
  const mutable = snapshot(1);
  const first = s.save(mutable);
  mutable.files[0] = "Note 2.md";
  await Promise.all([first, s.save(mutable), s.save(snapshot(3))]);
  assert.deepEqual(JSON.parse(d.files.get(primary)), snapshot(3));
  assert.deepEqual(JSON.parse(d.files.get(backup)), snapshot(2));
  assert.deepEqual(d.writes, [backup, primary, primary, backup, primary]);
});

test("external edits to either copy are detected before writing", async () => {
  for (const name of [primary, backup]) {
    const d = mockDirectory();
    const s = store(d);
    await s.read();
    await s.save(snapshot(1));
    d.files.set(name, JSON.stringify(snapshot(9)));
    await assert.rejects(s.save(snapshot(2)), { name: "WorkspaceConflictError" });
    assert.equal(d.writes.length, 2);
    assert.deepEqual(JSON.parse(d.files.get(name)), snapshot(9));
  }
});

test("a concurrent tab cannot overwrite the winner of a shared Web Lock", async () => {
  const d = mockDirectory();
  let lock = Promise.resolve();
  const navigator = { locks: { request(name, action) {
    const result = lock.then(action);
    lock = result.catch(() => {});
    return result;
  } } };
  const a = store(d, navigator);
  const b = store(d, navigator);
  await Promise.all([a.read(), b.read()]);
  await Promise.all([
    a.save(snapshot(1)),
    assert.rejects(b.save(snapshot(2)), { name: "WorkspaceConflictError" })
  ]);
  assert.deepEqual(JSON.parse(d.files.get(primary)), snapshot(1));
});
