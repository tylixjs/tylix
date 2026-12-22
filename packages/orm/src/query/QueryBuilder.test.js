import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SqliteAdapter } from "../adapters/SqliteAdapter.js";
import { ConnectionManager } from "../model/ConnectionManager.js";
import { Model } from "../model/Model.js";
import { onQuery } from "../instrumentation.js";

class Post extends Model {
  static table = "posts";
  static fillable = ["title", "views", "status"];
}

let tmpDir;
let adapter;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tylix-querybuilder-test-"));
  adapter = new SqliteAdapter({ filename: path.join(tmpDir, "test.sqlite") });
  await adapter.connect();
  await adapter.run(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      views INTEGER,
      status TEXT,
      created_at TEXT,
      updated_at TEXT
    )
  `);
  ConnectionManager.setAdapter(adapter);

  await Post.create({ title: "Draft Post", views: 10, status: "draft" });
  await Post.create({ title: "Popular Post", views: 500, status: "published" });
  await Post.create({ title: "Medium Post", views: 150, status: "published" });
});

afterEach(async () => {
  await adapter.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
  ConnectionManager.reset();
});

test("Post.query() with where() filters correctly", async () => {
  const results = await Post.query().where("status", "published").get();
  assert.equal(results.length, 2);
});

test("where() with explicit operator", async () => {
  const results = await Post.query().where("views", ">", 100).get();
  assert.equal(results.length, 2);
});

test("orderBy() and limit() chain correctly", async () => {
  const results = await Post.query()
    .where("status", "published")
    .orderBy("views", "DESC")
    .limit(1)
    .get();

  assert.equal(results.length, 1);
  assert.equal(results[0].title, "Popular Post");
});

test("first() returns a single row or null", async () => {
  const found = await Post.query().where("status", "draft").first();
  assert.equal(found.title, "Draft Post");

  const notFound = await Post.query().where("status", "archived").first();
  assert.equal(notFound, null);
});

test("count() returns the number of matching rows", async () => {
  const count = await Post.query().where("status", "published").count();
  assert.equal(count, 2);
});

test("count() asks the database for COUNT(*) instead of fetching the rows", async () => {
  const seen = [];
  const stop = onQuery((event) => seen.push(event.sql));
  try {
    assert.equal(await Post.count(), 3);
    assert.equal(await Post.where("views", ">", 100).count(), 2);
  } finally {
    stop();
  }
  assert.equal(seen.length, 2);
  assert.ok(seen.every((sql) => /SELECT COUNT\(\*\) AS count FROM posts/.test(sql)), seen.join("\n"));
});

test("count() respects limit and offset, like get()", async () => {
  assert.equal(await Post.query().limit(2).count(), 2);
  assert.equal(await Post.query().orderBy("id").limit(5).offset(2).count(), 1);
});

test("paginate() reports the total without loading every row", async () => {
  const seen = [];
  const stop = onQuery((event) => seen.push(event.sql));
  let page;
  try {
    page = await Post.paginate({ page: 1, limit: 2, where: { status: "published" } });
  } finally {
    stop();
  }
  assert.equal(page.meta.total, 2);
  assert.equal(page.data.length, 2);
  assert.ok(seen.some((sql) => /COUNT\(\*\)/.test(sql)));
  assert.ok(!seen.some((sql) => /^SELECT \* FROM posts WHERE status = \?$/.test(sql.trim())), seen.join("\n"));
});

test("select() returns only the named columns", async () => {
  const rows = await Post.select("id", "title").orderBy("id").get();
  assert.deepEqual(Object.keys(rows[0]).sort(), ["id", "title"]);
  assert.equal(rows[0].title, "Draft Post");
});

test("pluck() selects only the columns it returns", async () => {
  const seen = [];
  const stop = onQuery((event) => seen.push(event.sql));
  let titles, byId;
  const query = Post.query().where("status", "published").orderBy("views");
  try {
    titles = await query.pluck("title");
    byId = await query.pluck("title", "id");
  } finally {
    stop();
  }
  assert.deepEqual(titles, ["Medium Post", "Popular Post"]);
  assert.equal(Object.keys(byId).length, 2);
  assert.match(seen[0], /SELECT title FROM posts/);
  assert.match(seen[1], /SELECT title, id FROM posts/);
  // pluck() leaves the builder as it was
  assert.equal(Object.keys((await query.get())[0]).length, 6);
});

test("delete() removes the matching rows in one statement", async () => {
  const seen = [];
  const stop = onQuery((event) => seen.push(event.sql));
  let deleted;
  try {
    deleted = await Post.where("status", "published").where("views", ">", 200).delete();
  } finally {
    stop();
  }
  assert.equal(deleted, 1);
  assert.deepEqual(seen, ["DELETE FROM posts WHERE status = ? AND views > ?"]);
  assert.equal(await Post.count(), 2);
});

test("delete() refuses to run without a condition", async () => {
  await assert.rejects(() => Post.query().delete(), /at least one where/);
  assert.equal(await Post.count(), 3);
});

test("query() with no where() returns all rows", async () => {
  const results = await Post.query().get();
  assert.equal(results.length, 3);
});

test("each() reads every row in pieces, in id order", async () => {
  for (let i = 4; i <= 25; i++) await Post.create({ title: `Post ${i}`, views: i, status: "published" });
  const queries = [];
  const stop = onQuery((q) => queries.push(q));
  const ids = [];
  for await (const row of Post.query().each(10)) ids.push(row.id);
  stop();
  assert.deepEqual(ids, Array.from({ length: 25 }, (_, i) => i + 1));
  assert.equal(queries.length, 3);

  const limited = [];
  for await (const row of Post.where("status", "published").limit(7).each(3)) limited.push(row.id);
  assert.deepEqual(limited, [2, 3, 4, 5, 6, 7, 8]);
});

test("each() keeps the chosen columns and an orderBy()", async () => {
  const rows = [];
  for await (const row of Post.select("title").orderBy("views", "DESC").each(2)) rows.push({ ...row });
  assert.deepEqual(rows, [{ title: "Popular Post" }, { title: "Medium Post" }, { title: "Draft Post" }]);
  await assert.rejects(async () => {
    for await (const row of Post.query().each(0)) void row;
  }, /whole number/);
});

test("each() isn't disturbed by rows deleted on the way", async () => {
  const seen = [];
  for await (const row of Post.query().each(1)) {
    seen.push(row.title);
    await Post.delete(row.id);
  }
  assert.equal(seen.length, 3);
});
