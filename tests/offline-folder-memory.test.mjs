import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync(new URL("../local-markdown.html", import.meta.url), "utf8");
const start = html.indexOf("      function createFolderMemory(");
assert.notEqual(start, -1, "Missing createFolderMemory");
const end = html.indexOf("\n      }", start);
assert.notEqual(end, -1);
const memory = new Function("globalThis", "timeout", `
  ${html.slice(start, end + "\n      }".length)}
  return createFolderMemory(timeout);
`);

function handle(name) {
  return { kind: "directory", name, getFileHandle() {}, entries() {}, queryPermission() {}, requestPermission() {} };
}

// A put is durable only when its transaction commits. Tests can hold either
// the database open request or an individual commit to simulate a stalled tab.
function indexedDB() {
  const db = {
    opens: [], stores: [], actions: [], pending: [], closes: 0,
    open(name, version) {
      db.opens.push([name, version]);
      const request = {};
      const complete = () => {
        request.result = {
          objectStoreNames: { contains: name => db.stores.includes(name) },
          createObjectStore: name => db.stores.push(name),
          close() { db.closes++; },
          transaction(name, mode) {
            let aborted = false;
            const tx = {
              abort() {
                if (aborted) throw new DOMException("Inactive", "InvalidStateError");
                aborted = true;
                queueMicrotask(() => tx.onabort?.());
              },
              objectStore(store) {
                function issue(action, key, value) {
                  db.actions.push({ name, mode, store, action, key, value });
                  if (db.uncloneable && action === "put") throw new DOMException("Clone failed", "DataCloneError");
                  const op = {};
                  const commit = () => {
                    if (aborted) return;
                    if (db.fail) { tx.onerror?.(); return; }
                    if (action === "get") op.result = db.value;
                    else db.value = value;
                    op.onsuccess?.({ target: op });
                    tx.oncomplete?.();
                  };
                  if (db.holdCommit) {
                    db.pending.push(commit);
                    db.onHold?.();
                  }
                  else queueMicrotask(commit);
                  return op;
                }
                return {
                  get: key => issue("get", key),
                  put: (value, key) => issue("put", key, value),
                  delete: key => issue("delete", key)
                };
              }
            };
            return tx;
          }
        };
        if (!db.stores.length) request.onupgradeneeded?.({ target: request });
        request.onsuccess?.({ target: request });
      };
      if (db.holdOpen) db.pending.push(complete);
      else if (db.error) queueMicrotask(() => request[db.error]?.({ target: request }));
      else queueMicrotask(complete);
      return request;
    }
  };
  return db;
}

test("only the last directory handle is remembered, and forgetting deletes its key", async () => {
  const db = indexedDB();
  const folder = handle("Notes");
  const cache = memory({ indexedDB: db });
  assert.equal(await cache.read(), null);
  assert.equal(await cache.write(folder), true);
  assert.equal(await memory({ indexedDB: db }).read(), folder);
  assert.equal(await cache.write(null), true);
  assert.equal(await cache.read(), null);
  assert.deepEqual(db.stores, ["folder"]);
  for (const open of db.opens) assert.deepEqual(open, ["LocalMarkdownOffline", 1]);
  assert.deepEqual(db.actions.map(op => op.action), ["get", "put", "get", "delete", "get"]);
  for (const op of db.actions) {
    assert.equal(op.name, "folder");
    assert.equal(op.store, "folder");
    assert.equal(op.key, "last");
    assert.equal(op.value, op.action === "put" ? folder : undefined);
    assert.equal(op.mode, op.action === "get" ? "readonly" : "readwrite");
  }
});

test("stored values must have the shape of a usable directory handle", async () => {
  const db = indexedDB();
  const cache = memory({ indexedDB: db });
  for (const key of Object.keys(handle("Notes"))) {
    db.value = handle("Notes");
    delete db.value[key];
    assert.equal(await cache.read(), null, key);
  }
  db.value = { ...handle("Notes"), kind: "file" };
  assert.equal(await cache.read(), null);
});

test("missing, denied, blocked and failed opens do not prevent manual folder selection", async () => {
  for (const env of [
    {}, { get indexedDB() { throw new DOMException("Denied", "SecurityError"); } },
    { indexedDB: { open() { throw new Error("Unavailable"); } } },
    ...["onblocked", "onerror"].map(error => ({ indexedDB: Object.assign(indexedDB(), { error }) }))
  ]) {
    const cache = memory(env, 50);
    assert.equal(await cache.read(), null);
    assert.equal(await cache.write(handle("Notes")), false);
  }
});

test("transaction and cloning failures do not poison later writes", async () => {
  const db = indexedDB();
  const cache = memory({ indexedDB: db });
  db.fail = true;
  assert.equal(await cache.write(handle("Failed")), false);
  db.fail = false;
  db.uncloneable = true;
  assert.equal(await cache.write(handle("Not clonable")), false);
  db.uncloneable = false;
  const latest = handle("Latest");
  assert.equal(await cache.write(latest), true);
  assert.equal(db.value, latest);
});

test("a late open after timeout cannot overwrite a newer choice", { timeout: 2000 }, async () => {
  const db = indexedDB();
  const cache = memory({ indexedDB: db }, 15);
  db.holdOpen = true;
  assert.equal(await cache.read(), null);
  assert.equal(await cache.write(handle("Old")), false);
  db.holdOpen = false;
  const latest = handle("New");
  assert.equal(await cache.write(latest), true);
  for (const complete of db.pending) complete();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(db.actions.map(op => op.value), [latest]);
  assert.equal(db.value, latest);
  assert.equal(db.closes, db.opens.length);
});

test("writes are serialized and a timed-out transaction cannot commit later", { timeout: 2000 }, async () => {
  const db = indexedDB();
  const cache = memory({ indexedDB: db }, 40);
  db.holdCommit = true;
  const firstStarted = new Promise(resolve => { db.onHold = resolve; });
  const old = cache.write(handle("Old"));
  const latest = handle("New");
  const next = cache.write(latest);
  await firstStarted;
  assert.equal(db.actions.length, 1);
  db.holdCommit = false;
  assert.equal(await old, false);
  assert.equal(await next, true);
  db.pending[0]();
  assert.equal(db.value, latest);
});
