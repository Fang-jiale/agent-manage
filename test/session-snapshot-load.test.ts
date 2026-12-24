import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Bus } from "../src/bus.ts";
import type { Db, DbMessage } from "../src/db.ts";
import * as proto from "../src/protocol.ts";
import { Hub } from "../src/gateway/hub.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function settled() { await new Promise<void>((resolve) => setImmediate(resolve)); }

function fixture(t: TestContext, useBus = true) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hub = new Hub(90_000, 120_000, 300_000);
  const writes: proto.ActiveSessionTask[] = [];
  const messages: DbMessage[] = [];
  const notifications: proto.Message[] = [];
  const records = new Map<string, proto.ActiveSessionTask>();
  let running = 0;
  let maxRunning = 0;
  let beforeSet: (() => Promise<void>) | undefined;
  hub.db = {
    appendMessage: async (message: DbMessage) => { messages.push(message); },
    touchSession: async () => {},
  } as unknown as Db;
  if (useBus) hub.bus = {
    withSessionLock: async <T>(_owner: string, _session: string, fn: () => Promise<T>) => fn(),
    setSessionTask: async (_owner: string, snapshot: proto.ActiveSessionTask) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      const captured = JSON.parse(JSON.stringify(snapshot)) as proto.ActiveSessionTask;
      writes.push(captured);
      try {
        await beforeSet?.();
        records.set(snapshot.task_id, captured);
      } finally { running--; }
    },
    removeSessionTask: async (_owner: string, _session: string, taskID: string) => { records.delete(taskID); },
    listSessionTasks: async () => [...records.values()],
    setOwnerTaskSummary: async () => {},
    removeOwnerTaskSummary: async () => {},
    listOwnerTaskSummaries: async () => [],
    hasSessionTasks: async () => records.size > 0,
    publishUserMessage: async (_owner: string, message: proto.Message) => { notifications.push(message); },
  } as unknown as Bus;
  const internal = hub as unknown as {
    activeTaskInfo(taskID: string): proto.ActiveSessionTask | undefined;
    taskSnapshotWrites: Map<string, { inFlight?: Promise<void>; timer?: NodeJS.Timeout; dirty: boolean; notify: boolean; urgent: boolean }>;
  };
  const clone = t.mock.method(internal, "activeTaskInfo");
  const queue = t.mock.method(hub, "withSessionWrite");
  return {
    hub, internal, clone, queue, writes, messages, notifications, records,
    get maxRunning() { return maxRunning; },
    blockSet(fn: () => Promise<void>) { beforeSet = fn; },
    async close() { hub.shutdown(); await hub.waitForAllSessionWrites(); },
  };
}

function chunks(hub: Hub, count = 100) {
  for (let i = 0; i < count; i++) hub.bufferProgressChunk("task", "owner", "agent", "session", { type: proto.CHUNK_TYPE_TEXT, content: proto.textContent(`chunk ${i}`) });
}

test("100 ordinary chunks create one checkpoint after 2 seconds without directory notifications", async (t) => {
  const f = fixture(t);
  try {
    f.hub.trackTask("task", "agent", "owner", "session");
    await f.hub.waitForSessionWrites("owner", "session");
    assert.equal(f.writes.length, 1, "creation publishes immediately");
    const notifications = f.notifications.length;
    chunks(f.hub);
    t.mock.timers.tick(1999);
    await settled();
    assert.equal(f.writes.length, 1);
    assert.equal(f.clone.mock.callCount(), 1, "ordinary chunks do not deep-copy the growing buffer early");
    t.mock.timers.tick(1);
    await f.hub.waitForSessionWrites("owner", "session");
    assert.equal(f.writes.length, 2);
    assert.equal(f.writes[1].content.chunks.length, 100);
    assert.equal(f.clone.mock.callCount(), 2);
    assert.equal(f.notifications.length, notifications);
    assert.equal(f.maxRunning, 1);
    assert.equal(f.internal.taskSnapshotWrites.size, 0);
  } finally { await f.close(); }
});

test("a slow Redis write has only one queued write and one dirty marker for 100 chunks", async (t) => {
  const f = fixture(t);
  const gate = deferred();
  f.blockSet(() => gate.promise);
  try {
    f.hub.trackTask("task", "agent", "owner", "session");
    await settled();
    chunks(f.hub);
    t.mock.timers.tick(20_000);
    await settled();
    assert.equal(f.writes.length, 1);
    assert.equal(f.queue.mock.callCount(), 1, "time and incoming chunks must not enqueue redundant writes");
    const pending = f.internal.taskSnapshotWrites.get("task")!;
    assert.ok(pending.inFlight);
    assert.equal(pending.dirty, true);
    assert.equal(pending.timer, undefined);
    gate.resolve();
    await f.hub.waitForSessionWrites("owner", "session");
    assert.equal(f.writes.length, 1);
    t.mock.timers.tick(2000);
    await f.hub.waitForSessionWrites("owner", "session");
    assert.equal(f.writes.length, 2);
    assert.equal(f.writes[1].content.chunks.length, 100);
    assert.equal(f.queue.mock.callCount(), 2);
    assert.equal(f.maxRunning, 1);
  } finally { gate.resolve(); await f.close(); }
});

test("a queued snapshot absorbs a 100-chunk burst and a critical interaction before copying", async (t) => {
  const f = fixture(t);
  const lock = deferred();
  try {
    const held = f.hub.withSessionWrite("owner", "session", () => lock.promise);
    await settled();
    f.hub.trackTask("task", "agent", "owner", "session");
    chunks(f.hub);
    f.hub.bufferProgressChunk("task", "owner", "agent", "session", { type: proto.CHUNK_TYPE_CONFIRM_REQUIRED, confirm_id: "confirm" });
    t.mock.timers.tick(20_000);
    await settled();
    assert.equal(f.queue.mock.callCount(), 2, "one held session operation plus one queued snapshot");
    assert.equal(f.clone.mock.callCount(), 0);
    lock.resolve();
    await held;
    await f.hub.waitForSessionWrites("owner", "session");
    assert.equal(f.writes.length, 1);
    assert.equal(f.clone.mock.callCount(), 1);
    assert.equal(f.writes[0].content.chunks.length, 101);
    assert.equal(f.writes[0].status, "waiting");
  } finally { lock.resolve(); await f.close(); }
});

test("critical interaction and its answer bypass the ordinary checkpoint timer", async (t) => {
  const f = fixture(t);
  const gate = deferred();
  f.blockSet(() => gate.promise);
  try {
    f.hub.trackTask("task", "agent", "owner", "session");
    await settled();
    chunks(f.hub);
    f.hub.bufferProgressChunk("task", "owner", "agent", "session", { type: proto.CHUNK_TYPE_CONFIRM_REQUIRED, confirm_id: "confirm" });
    assert.equal(f.queue.mock.callCount(), 1);
    gate.resolve();
    await f.hub.waitForSessionWrites("owner", "session");
    assert.equal(f.writes.length, 2, "critical follow-up runs immediately once the slow write releases");
    assert.equal(f.writes[1].status, "waiting");
    f.hub.markRespondedChunk("task", "confirm", "", "", { decision: "allow" });
    await f.hub.waitForSessionWrites("owner", "session");
    assert.equal(f.writes.length, 3, "an accepted interaction is checkpointed without advancing two seconds");
    assert.equal(f.writes[2].status, "running");
    assert.equal(f.maxRunning, 1);
    assert.equal(f.internal.taskSnapshotWrites.size, 0);
  } finally { gate.resolve(); await f.close(); }
});

test("done clears an in-flight snapshot's dirty work and cannot resurrect Redis after the final write", async (t) => {
  const f = fixture(t);
  const gate = deferred();
  try {
    f.hub.trackTask("task", "agent", "owner", "session");
    await f.hub.waitForSessionWrites("owner", "session");
    f.blockSet(() => gate.promise);
    chunks(f.hub);
    t.mock.timers.tick(2000);
    await settled();
    assert.equal(f.writes.length, 2);
    chunks(f.hub);
    f.hub.bufferProgressChunk("task", "owner", "agent", "session", { type: proto.CHUNK_TYPE_CONFIRM_REQUIRED, confirm_id: "confirm" });
    f.hub.untrackTask("task", true);
    f.hub.flushTaskBuffer("task");
    assert.equal(f.internal.taskSnapshotWrites.size, 0);
    t.mock.timers.tick(20_000);
    gate.resolve();
    await f.hub.waitForAllSessionWrites();
    assert.equal(f.writes.length, 2);
    assert.equal(f.records.size, 0);
    assert.equal(f.messages.length, 1);
    t.mock.timers.tick(20_000);
    await settled();
    assert.equal(f.writes.length, 2);
    assert.equal(f.records.size, 0);
    assert.equal(f.maxRunning, 1);
  } finally { gate.resolve(); await f.close(); }
});

test("ending before a queued snapshot runs skips serialization and clears all pending work", async (t) => {
  const f = fixture(t);
  const lock = deferred();
  try {
    const held = f.hub.withSessionWrite("owner", "session", () => lock.promise);
    await settled();
    f.hub.trackTask("task", "agent", "owner", "session");
    chunks(f.hub);
    f.hub.untrackTask("task", true);
    f.hub.flushTaskBuffer("task", "任务已取消");
    lock.resolve();
    await held;
    await f.hub.waitForAllSessionWrites();
    t.mock.timers.tick(20_000);
    await settled();
    assert.equal(f.writes.length, 0);
    assert.equal(f.clone.mock.callCount(), 0);
    assert.equal(f.records.size, 0);
    assert.equal(f.internal.taskSnapshotWrites.size, 0);
    assert.equal(JSON.parse(f.messages[0].content).status, "cancelled");
  } finally { lock.resolve(); await f.close(); }
});

test("single-instance ordinary text never serializes a snapshot while explicit reads remain isolated", async (t) => {
  const f = fixture(t, false);
  try {
    f.hub.trackTask("task", "agent", "owner", "session");
    await f.hub.waitForSessionWrites("owner", "session");
    chunks(f.hub);
    t.mock.timers.tick(20_000);
    await settled();
    assert.equal(f.clone.mock.callCount(), 0);
    assert.equal(f.internal.taskSnapshotWrites.size, 0);
    assert.equal(await f.hub.hasActiveSessionTasks("owner", "session"), true);
    assert.equal(await f.hub.hasActiveSessionTasks("another-owner", "session"), false);
    const read = await f.hub.activeSessionTasks("owner", "session");
    chunks(f.hub, 1);
    assert.equal(f.clone.mock.callCount(), 1);
    assert.equal(read[0].content.chunks.length, 100);
  } finally { await f.close(); }
});

test("failed Redis snapshots retry at the checkpoint interval and merge incoming chunks", async (t) => {
  const f = fixture(t);
  let failing = true;
  f.blockSet(async () => { if (failing) throw new Error("temporary snapshot failure"); });
  try {
    f.hub.trackTask("task", "agent", "owner", "session");
    await assert.rejects(f.hub.waitForSessionWrites("owner", "session"), /temporary snapshot failure/);
    await settled();
    assert.equal(f.writes.length, 1);
    chunks(f.hub);
    t.mock.timers.tick(1999);
    await settled();
    assert.equal(f.writes.length, 1, "a failure must not immediately spin in a retry loop");
    failing = false;
    t.mock.timers.tick(1);
    await f.hub.waitForSessionWrites("owner", "session");
    assert.equal(f.writes.length, 2);
    assert.equal(f.writes[1].content.chunks.length, 100);
    assert.equal(f.maxRunning, 1);
    assert.equal(f.notifications.filter((m) => m.method === proto.METHOD_SESSION_CHANGED).length, 1, "the delayed creation notification survives a failed checkpoint");
    assert.equal(f.internal.taskSnapshotWrites.size, 0);
  } finally { failing = false; await f.close(); }
});
