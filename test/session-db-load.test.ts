import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import mysql from "mysql2/promise";
import { Db } from "../src/db.ts";
import { storedPreview } from "../src/session-summary.ts";

const DATABASE_URL = process.env.AGENT_MANAGE_TEST_DATABASE_URL;
const SUMMARY_MIGRATION = "0007-session-history-summary";

async function fixture(t: TestContext): Promise<{ db: Db; owner: string; session: string } | undefined> {
  // This suite never falls back to a development or deployed database.
  if (!DATABASE_URL) { t.skip("requires an explicitly isolated test database"); return; }
  const db = new Db(DATABASE_URL);
  await db.init();
  const owner = "summary-" + crypto.randomUUID();
  const session = crypto.randomUUID();
  await db.createSession({ id: session, owner_id: owner, agent_id: "agent-summary", title: "summary" });
  t.after(async () => {
    for (const row of await db.listSessions(owner)) await db.deleteSession(owner, row.id);
    await db.close();
  });
  return { db, owner, session };
}

test("stored previews stay bounded and preserve existing text, attachment and chunk formatting", () => {
  assert.equal(storedPreview("user", JSON.stringify({ text: "**hello**\n  world" })), "hello world");
  assert.equal(storedPreview("user", JSON.stringify({ attachments: [{ name: "notes.txt" }] })), "[附件] notes.txt");
  assert.equal(storedPreview("assistant", JSON.stringify({ chunks: [{ type: "text", text: "# reply" }] })), "reply");
  assert.equal(storedPreview("assistant", JSON.stringify({ chunks: [{ type: "result" }] })), "[result]");
  assert.equal(storedPreview("user", "not JSON"), "");
  assert.equal(storedPreview("assistant", "null"), "");
  assert.equal(storedPreview("user", JSON.stringify({ text: "字".repeat(90) })), "字".repeat(80) + "…");
  assert.equal(storedPreview("user", JSON.stringify({ text: "😀".repeat(90) })), "😀".repeat(80) + "…");
  assert.equal(storedPreview("assistant", JSON.stringify({ chunks: [
    { type: "text", content: [{ type: "text", text: "raw " }] },
    { type: "thinking", content: [{ type: "text", text: "private reasoning" }] },
    { type: "text", content: "stream " }, { type: "text", text: "complete" },
  ] })), "raw stream complete");
});

test("session rows cache exact counts and short previews, including idempotent and concurrent writes", async (t) => {
  const fx = await fixture(t);
  if (!fx) return;
  const { db, owner, session } = fx;
  const first = { id: crypto.randomUUID(), session_id: session, owner_id: owner, agent_id: "agent-summary",
    role: "user", content: JSON.stringify({ text: "first question" }), task_id: "first-task", created_at: 1000 };
  assert.equal((await db.getSession(owner, session))?.history_version, 1);
  await Promise.all(Array.from({ length: 8 }, () => db.appendMessage(first)));
  assert.equal(await db.countMessages(owner, session), 1);
  assert.equal((await db.getSession(owner, session))?.history_version, 2);
  await assert.rejects(db.appendMessage({ ...first, content: JSON.stringify({ text: "conflicting retry" }) }), /message id already used/);
  assert.equal(await db.countMessages(owner, session), 1);
  await Promise.all(Array.from({ length: 8 }, (_, index) => db.appendMessage({
    ...first, id: crypto.randomUUID(), task_id: "parallel-" + index,
    content: JSON.stringify({ text: "parallel " + index }),
  })));
  const rows = await db.listMessages(owner, session, 20);
  assert.equal(rows.length, 9);
  assert.equal(new Set(rows.map((row) => row.created_at)).size, 9);
  const cached = (await db.getSession(owner, session))!;
  assert.equal(cached.message_count, rows.length);
  assert.equal(cached.history_version, 10);
  assert.equal(cached.last_message_id, rows.at(-1)?.id);
  assert.equal(cached.last_message_at, rows.at(-1)?.created_at);
  assert.equal(cached.preview, storedPreview(rows.at(-1)!.role, rows.at(-1)!.content));
  assert.equal((await db.listSessions(owner, "agent-summary"))[0].message_count, 9);
  assert.equal(await db.countMessages("other-owner", session), 0);

  // A large result belongs only in messages; the directory stores at most 81
  // Unicode code points and its compatibility method returns a small JSON body.
  const huge = { ...first, id: crypto.randomUUID(), role: "assistant", task_id: "huge",
    content: JSON.stringify({ chunks: [{ type: "text", text: "answer " + "x".repeat(4 * 1024 * 1024) }] }) };
  await db.appendMessage(huge);
  const summary = (await db.getSession(owner, session))!;
  assert.equal(summary.message_count, 10);
  assert.equal(summary.history_version, 11);
  assert.equal(Array.from(summary.preview).length, 81);
  assert.equal(summary.last_message_role, "assistant");
  const compatibility = await db.listLastMessages(owner);
  assert.ok(Buffer.byteLength(compatibility[0].content) < 512);
  assert.equal(storedPreview(compatibility[0].role, compatibility[0].content), summary.preview);
  const latest = await db.listMessages(owner, session, 1);
  assert.equal(latest[0].content, huge.content);
});

test("metadata revisions change only for real changes and clearing resets every cached aggregate", async (t) => {
  const fx = await fixture(t);
  if (!fx) return;
  const { db, owner, session } = fx;
  const initial = (await db.getSession(owner, session))!;
  assert.equal(await db.renameSession(owner, session, initial.title), true);
  assert.equal(await db.setSessionWorkdir(owner, session, null), true);
  assert.equal((await db.getSession(owner, session))?.history_version, 1);
  assert.equal(await db.renameSession(owner, session, "renamed"), true);
  assert.equal((await db.getSession(owner, session))?.history_version, 2);
  assert.equal(await db.setSessionWorkdir(owner, session, "/workspace"), true);
  const changed = (await db.getSession(owner, session))!;
  assert.equal(changed.history_version, 3);
  await db.setSessionWorkdir(owner, session, "/workspace");
  await db.renameSession(owner, session, "renamed");
  await db.touchSession(session, changed.updated_at - 1000);
  assert.equal((await db.getSession(owner, session))?.updated_at, changed.updated_at);
  await db.touchSession(session, changed.updated_at + 1000);
  assert.equal((await db.getSession(owner, session))?.history_version, 3);
  // The schema uses a case-insensitive collation, but names and Linux paths
  // must still record case-only edits as real changes.
  await db.renameSession(owner, session, "Renamed");
  await db.setSessionWorkdir(owner, session, "/Workspace");
  assert.equal((await db.getSession(owner, session))?.history_version, 5);
  assert.equal((await db.getSession(owner, session))?.title, "Renamed");
  assert.equal((await db.getSession(owner, session))?.workdir, "/Workspace");

  await db.appendMessage({ id: crypto.randomUUID(), session_id: session, owner_id: owner, agent_id: "agent-summary",
    role: "user", content: JSON.stringify({ text: "will be removed" }), task_id: "task-clear" });
  assert.equal(await db.clearSessionMessages("other-owner", session), false);
  assert.equal(await db.clearSessionMessages(owner, session), true);
  const cleared = (await db.getSession(owner, session))!;
  assert.equal(cleared.history_version, 7);
  assert.equal(cleared.message_count, 0);
  assert.equal(cleared.preview, "");
  assert.equal(cleared.last_message_id, null);
  assert.equal(cleared.last_message_role, null);
  assert.equal(cleared.last_message_at, null);
  assert.equal(await db.countMessages(owner, session), 0);
  assert.deepEqual(await db.listLastMessages(owner), []);
  assert.deepEqual(await db.listMessages(owner, session, 10), []);
  assert.equal(await db.renameSession("other-owner", session, "foreign"), false);
  assert.equal(await db.setSessionWorkdir("other-owner", session, "/foreign"), false);
});

test("message and summary writes roll back together, and deleted sessions cannot acquire late messages", async (t) => {
  const fx = await fixture(t);
  if (!fx) return;
  const { db, owner, session } = fx;
  const originalTransaction = db.withTransaction.bind(db);
  const message = { id: crypto.randomUUID(), session_id: session, owner_id: owner, agent_id: "agent-summary",
    role: "user", content: JSON.stringify({ text: "must not partially persist" }), task_id: "rollback" };
  try {
    // Force a real SQL failure after the INSERT, without global MySQL trigger
    // privileges. The normal transaction must roll back the inserted message.
    db.withTransaction = <T>(fn: (conn: mysql.PoolConnection) => Promise<T>): Promise<T> => originalTransaction(async (conn) => {
      const observed = conn as unknown as { query: (...args: unknown[]) => Promise<unknown> };
      const original = observed.query;
      observed.query = (...args) => {
        if (typeof args[0] === "string" && args[0].startsWith("UPDATE sessions SET message_count =")) {
          return Reflect.apply(original, conn, ["UPDATE sessions SET injected_summary_write_failure = 1 WHERE id = ?", [session]]);
        }
        return Reflect.apply(original, conn, args);
      };
      try { return await fn(conn); }
      finally { observed.query = original; }
    });
    await assert.rejects(db.appendMessage(message), /injected_summary_write_failure/);
    assert.equal((await db.getSession(owner, session))?.message_count, 0);
    assert.equal((await db.getSession(owner, session))?.history_version, 1);
    assert.deepEqual(await db.listMessages(owner, session, 10), []);
    db.withTransaction = originalTransaction;
    await db.appendMessage(message);
    assert.equal(await db.deleteSession(owner, session), true);
    await assert.rejects(db.appendMessage({ ...message, id: crypto.randomUUID() }), /session not found/);
    assert.equal(await db.getSession(owner, session), undefined);
    assert.deepEqual(await db.listMessages(owner, session, 10), []);
  } finally {
    db.withTransaction = originalTransaction;
  }
});

test("directory and count reads use only cached session rows, with no history counts or window scans", async (t) => {
  const fx = await fixture(t);
  if (!fx) return;
  const { db, owner, session } = fx;
  await db.appendMessage({ id: crypto.randomUUID(), session_id: session, owner_id: owner, agent_id: "agent-summary",
    role: "user", content: JSON.stringify({ text: "preview" }), task_id: "query-shape" });
  const pool = (db as unknown as { pool: mysql.Pool }).pool;
  const observed = pool as unknown as { query: (...args: unknown[]) => Promise<unknown> };
  const original = observed.query;
  const reads: { sql: string; values: unknown[] }[] = [];
  observed.query = (...args) => {
    if (typeof args[0] === "string") reads.push({ sql: args[0], values: Array.isArray(args[1]) ? args[1] : [] });
    return Reflect.apply(original, pool, args);
  };
  try {
    assert.equal((await db.listSessions(owner)).length, 1);
    assert.equal((await db.listSessions(owner, "agent-summary")).length, 1);
    assert.equal((await db.listLastMessages(owner)).length, 1);
    assert.equal(await db.countMessages(owner, session), 1);
    assert.equal((await db.getSession(owner, session))?.message_count, 1);
  } finally {
    observed.query = original;
  }
  assert.equal(reads.length, 5);
  for (const { sql, values } of reads) {
    assert.match(sql, /\bsessions\b/i);
    assert.doesNotMatch(sql, /\bmessages\b|\bCOUNT\s*\(|ROW_NUMBER|\bOVER\s*\(/i);
    const [plan] = await pool.query("EXPLAIN FORMAT=TRADITIONAL " + sql, values);
    assert.ok((plan as { table: string | null }[]).every((row) => row.table === null || row.table === "s" || row.table === "sessions"), JSON.stringify(plan));
  }
});

test("legacy session summaries are backfilled once and concurrent initializers share the migration", async (t) => {
  if (!DATABASE_URL) { t.skip("requires an explicitly isolated test database"); return; }
  const db = new Db(DATABASE_URL);
  await db.init();
  const raw = await mysql.createConnection(DATABASE_URL);
  const suffix = crypto.randomBytes(5).toString("hex");
  const backupSessions = "summary_sessions_" + suffix;
  const backupMessages = "summary_messages_" + suffix;
  let swapped = false;
  let second: Db | undefined;
  const [migrationRows] = await raw.query("SELECT version, applied_at, note FROM schema_migrations WHERE version = ?", [SUMMARY_MIGRATION]);
  const migration = (migrationRows as { version: string; applied_at: number; note: string }[])[0];
  try {
    // Preserve every preexisting table row while exercising a real pre-upgrade
    // schema in the runner's disposable database. Top-level tests run serially.
    await raw.query("RENAME TABLE sessions TO ??, messages TO ??", [backupSessions, backupMessages]);
    swapped = true;
    await raw.query("CREATE TABLE sessions LIKE ??", [backupSessions]);
    await raw.query("ALTER TABLE sessions DROP COLUMN message_count, DROP COLUMN preview, DROP COLUMN history_version, DROP COLUMN last_message_id, DROP COLUMN last_message_role, DROP COLUMN last_message_at");
    await raw.query("CREATE TABLE messages LIKE ??", [backupMessages]);
    await raw.query("DELETE FROM schema_migrations WHERE version = ?", [SUMMARY_MIGRATION]);
    await raw.query("INSERT INTO sessions (id, owner_id, agent_id, title, created_at, updated_at) VALUES ('legacy', 'legacy-owner', 'agent-a', 'old history', 1, 5), ('empty', 'legacy-owner', 'agent-a', 'empty history', 1, 5)");
    const finalContent = JSON.stringify({ chunks: [{ type: "text", text: "# migrated " + "文".repeat(1000) }] });
    await raw.query("INSERT INTO messages (id, session_id, owner_id, agent_id, role, content, task_id, created_at) VALUES ?", [[
      ["legacy-a", "legacy", "legacy-owner", "agent-a", "user", JSON.stringify({ text: "old question" }), "old-task", 10],
      ["legacy-b", "legacy", "legacy-owner", "agent-a", "assistant", JSON.stringify({ chunks: [{ type: "text", text: "older reply" }] }), "old-task", 20],
      ["legacy-z", "legacy", "legacy-owner", "agent-a", "assistant", finalContent, "old-task-2", 20],
      ["foreign", "legacy", "different-owner", "agent-a", "user", JSON.stringify({ text: "must not leak" }), null, 30],
    ]]);
    second = new Db(DATABASE_URL);
    await Promise.all([db.init(), second.init()]);
    const migrated = (await db.getSession("legacy-owner", "legacy"))!;
    assert.equal(migrated.message_count, 3);
    assert.equal(migrated.preview, storedPreview("assistant", finalContent));
    assert.equal(migrated.last_message_id, "legacy-z");
    assert.equal(migrated.last_message_role, "assistant");
    assert.equal(migrated.last_message_at, 20);
    assert.equal(migrated.history_version, 1);
    const empty = (await db.getSession("legacy-owner", "empty"))!;
    assert.equal(empty.message_count, 0);
    assert.equal(empty.preview, "");
    assert.equal(empty.last_message_id, null);
    const entries = (await db.listMigrations()).filter((entry) => entry.version === SUMMARY_MIGRATION);
    assert.equal(entries.length, 1);
    const appliedAt = entries[0].applied_at;
    // A deliberate sentinel proves another startup does not rescan old history.
    await raw.query("UPDATE sessions SET message_count = 99, preview = 'no migration replay' WHERE id = 'legacy'");
    await db.init();
    assert.equal((await db.getSession("legacy-owner", "legacy"))?.message_count, 99);
    assert.equal((await db.getSession("legacy-owner", "legacy"))?.preview, "no migration replay");
    assert.equal((await db.listMigrations()).find((entry) => entry.version === SUMMARY_MIGRATION)?.applied_at, appliedAt);
  } finally {
    await second?.close();
    if (swapped) {
      await raw.query("DROP TABLE IF EXISTS sessions, messages");
      await raw.query("RENAME TABLE ?? TO sessions, ?? TO messages", [backupSessions, backupMessages]);
      await raw.query("DELETE FROM schema_migrations WHERE version = ?", [SUMMARY_MIGRATION]);
      if (migration) await raw.query("INSERT INTO schema_migrations (version, applied_at, note) VALUES (?, ?, ?)", [migration.version, migration.applied_at, migration.note]);
    }
    await raw.end();
    await db.close();
  }
});
