import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SqliteAdapter } from "./SqliteAdapter.js";

test("connects, creates a table, inserts, and queries rows", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tylix-orm-test-"));
  const dbFile = path.join(tmpDir, "test.sqlite");

  const adapter = new SqliteAdapter({ filename: dbFile });
  await adapter.connect();

  await adapter.run(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL
    )
  `);

  await adapter.run("INSERT INTO posts (title) VALUES (?)", ["Hello Tylix"]);
  await adapter.run("INSERT INTO posts (title) VALUES (?)", ["Second Post"]);

  const all = await adapter.all("SELECT * FROM posts");
  assert.equal(all.length, 2);
  assert.equal(all[0].title, "Hello Tylix");

  const one = await adapter.get("SELECT * FROM posts WHERE id = ?", [1]);
  assert.equal(one.title, "Hello Tylix");

  await adapter.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("ensureConnected throws if used before connect()", async () => {
  const adapter = new SqliteAdapter({ filename: ":memory:" });
  await assert.rejects(() => adapter.all("SELECT 1"));
});

test("a file database uses WAL, so a write commits while another process is reading", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tylix-wal-"));
  const file = path.join(dir, "app.sqlite");
  const a = await new SqliteAdapter({ filename: file }).connect();
  assert.equal((await a.get("PRAGMA journal_mode")).journal_mode, "wal");
  assert.equal((await a.get("PRAGMA synchronous")).synchronous, 1, "NORMAL");
  await a.run("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");

  // Another process is in the middle of a long read. Without WAL a write
  // here can't commit until that read ends ("database is locked" once
  // the busy timeout runs out); with WAL it commits at once.
  const reader = await new SqliteAdapter({ filename: file }).connect();
  await reader.run("BEGIN");
  assert.deepEqual(await reader.all("SELECT v FROM t"), []);
  const writer = await new SqliteAdapter({ filename: file, busyTimeoutMs: 0 }).connect();
  await writer.run("INSERT INTO t (v) VALUES ('written during the read')");
  assert.deepEqual(await reader.all("SELECT v FROM t"), [], "the reader keeps its snapshot");
  await reader.run("COMMIT");
  assert.equal((await reader.all("SELECT v FROM t")).length, 1);
  await a.close();
  await reader.close();
  await writer.close();

  const kept = path.join(dir, "kept.sqlite");
  const c = await new SqliteAdapter({ filename: kept, journalMode: null }).connect();
  assert.equal((await c.get("PRAGMA journal_mode")).journal_mode, "delete", "null keeps the file's mode");
  await c.close();
  const memory = await new SqliteAdapter({ filename: ":memory:" }).connect();
  assert.equal((await memory.get("PRAGMA journal_mode")).journal_mode, "memory");
  await memory.close();
});

// node:sqlite reads an object given first as named parameters, and then
// binds the values after it from the first "?" on.
test("a value that is an object is refused, and never moves the values after it", async () => {
  const db = await new SqliteAdapter({ filename: ":memory:" }).connect();
  await db.run("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, role TEXT, bio TEXT)");
  for (const name of [{}, [], { role: "admin" }]) {
    await assert.rejects(
      db.run("INSERT INTO users (name, role, bio) VALUES (?, ?, ?)", [name, "member", "admin"]),
      /cannot be bound to SQLite parameter 1/,
      JSON.stringify(name),
    );
    await assert.rejects(db.get("SELECT * FROM users WHERE name = ?", [name]), /cannot be bound/);
    await assert.rejects(db.all("SELECT * FROM users WHERE name = ?", [name]), /cannot be bound/);
  }
  assert.deepEqual(await db.all("SELECT * FROM users"), []);

  // Bytes are a value (BLOB), not names.
  await db.run("INSERT INTO users (name, role) VALUES (?, ?)", [Buffer.from("ab"), null]);
  const row = await db.get("SELECT * FROM users WHERE name = ?", [Buffer.from("ab")]);
  assert.deepEqual([Buffer.from(row.name).toString(), row.role], ["ab", null]);
  await db.close();
});

test("booleans and dates can be written and compared, as on the other databases", async () => {
  const db = await new SqliteAdapter({ filename: ":memory:" }).connect();
  await db.run("CREATE TABLE t (id INTEGER PRIMARY KEY, pinned INTEGER, at TEXT)");
  const at = new Date("2026-12-24T15:33:49.053Z");
  await db.run("INSERT INTO t (pinned, at) VALUES (?, ?)", [true, at]);
  await db.run("INSERT INTO t (pinned, at) VALUES (?, ?)", [false, null]);
  assert.deepEqual((await db.all("SELECT * FROM t")).map((r) => ({ ...r })), [
    { id: 1, pinned: 1, at: "2026-12-24T15:33:49.053Z" },
    { id: 2, pinned: 0, at: null },
  ]);
  assert.equal((await db.query("t", { wheres: [{ field: "pinned", operator: "=", value: true }], orders: [] })).length, 1);
  assert.equal((await db.all("SELECT id FROM t WHERE at <= ?", [at])).length, 1);
  assert.equal(await db.updateWhere("t", { pinned: false }, { pinned: true }), 1);
  await assert.rejects(() => db.run("INSERT INTO t (pinned) VALUES (?)", [undefined]), "undefined is a mistake, not a value");
  await db.close();
});
