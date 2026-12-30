import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.mjs";

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tongqi-store-"));
  const stateDir = path.join(root, ".state");
  return { root, stateDir, store: new Store(root, stateDir, "demo/repo") };
}

test("store reads null before first write and persists updates atomically", async () => {
  const { root, stateDir, store } = await setup();
  assert.equal(store.read(), null);
  const value = store.update((state, now) => {
    state.tasks.push({ taskId: "t-1", title: "first", progress: "active" });
    return { now, repo: state.repo };
  });
  assert.equal(value.repo, "demo/repo");
  assert.match(value.now.toString(), /^\d+$/);
  const state = store.read();
  assert.equal(state.version, 1);
  assert.equal(state.tasks.length, 1);
  assert.equal(state.tasks[0].title, "first");
  assert.equal(state.repo, "demo/repo");
  assert.ok(fsSync.existsSync(path.join(stateDir, "state.json")));
  assert.equal(fsSync.existsSync(path.join(stateDir, "state.lock")), false, "the lock is released after update");
  await fs.rm(root, { recursive: true, force: true });
});

test("a thrown callback leaves the stored state untouched", async () => {
  const { store } = await setup();
  store.update((state) => {
    state.tasks.push({ taskId: "t-1" });
  });
  const before = store.read();
  assert.throws(
    () =>
      store.update((state) => {
        state.tasks.push({ taskId: "t-2" });
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.deepEqual(store.read(), before);
});

test("corrupt and unknown-version state files raise typed errors", async () => {
  const { stateDir, store } = await setup();
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(path.join(stateDir, "state.json"), "{not json");
  assert.throws(() => store.read(), (error) => error.code === "STORE_CORRUPT");
  await fs.writeFile(path.join(stateDir, "state.json"), JSON.stringify({ version: 99 }));
  assert.throws(() => store.read(), (error) => error.code === "STORE_VERSION");
});

test("messages are capped and messageSeq is preserved", async () => {
  const { store } = await setup();
  store.update((state) => {
    state.messageSeq = 10;
    for (let i = 0; i < 510; i++) state.messages.push({ seq: i + 1, text: String(i) });
  });
  const state = store.read();
  assert.equal(state.messages.length, 500);
  assert.equal(state.messages[0].seq, 11);
  assert.equal(state.messages.at(-1).seq, 510);
  assert.equal(state.messageSeq, 10);
});
