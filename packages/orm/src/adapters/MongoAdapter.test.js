import { test } from "node:test";
import assert from "node:assert/strict";
import { parseQuery, MongoAdapter } from "./MongoAdapter.js";

test("recognizes SELECT * FROM table", () => {
  assert.deepEqual(parseQuery("SELECT * FROM posts"), { type: "findAll", table: "posts" });
});

test("recognizes SELECT * FROM table WHERE field = ?", () => {
  assert.deepEqual(parseQuery("SELECT * FROM posts WHERE id = ?"), {
    type: "findOne",
    table: "posts",
    field: "id",
  });
});

test("recognizes INSERT INTO table (cols) VALUES (?...)", () => {
  const result = parseQuery("INSERT INTO posts (title, body) VALUES (?, ?)");
  assert.equal(result.type, "insert");
  assert.equal(result.table, "posts");
  assert.deepEqual(result.columns, ["title", "body"]);
});

test("recognizes UPDATE table SET col=?,col=? WHERE field = ?", () => {
  const result = parseQuery("UPDATE posts SET title = ?, body = ? WHERE id = ?");
  assert.equal(result.type, "update");
  assert.deepEqual(result.columns, ["title", "body"]);
  assert.equal(result.whereField, "id");
});

test("recognizes DELETE FROM table WHERE field = ?", () => {
  assert.deepEqual(parseQuery("DELETE FROM posts WHERE id = ?"), {
    type: "delete",
    table: "posts",
    field: "id",
  });
});

test("recognizes CREATE TABLE IF NOT EXISTS as a no-op shape", () => {
  const result = parseQuery("CREATE TABLE IF NOT EXISTS posts (id INT)");
  assert.equal(result.type, "createTable");
  assert.equal(result.table, "posts");
});

test("throws clearly on an unrecognized query shape", () => {
  assert.throws(() => parseQuery("SELECT COUNT(*) FROM posts"), /does not recognize/);
});

test("ensureConnected throws before connect() is called", async () => {
  const adapter = new MongoAdapter({ database: "test" });
  await assert.rejects(() => adapter.all("SELECT * FROM posts"));
});

// A collection that records what it was asked, for the query() and
// countQuery() calls below.
function fakeDb(calls) {
  return {
    collection: (name) => ({
      countDocuments: async (filter, options) => {
        calls.push({ name, op: "count", filter, options });
        return 7;
      },
      find: (filter, options) => {
        calls.push({ name, op: "find", filter, options });
        const cursor = { sort: () => cursor, skip: () => cursor, limit: () => cursor, toArray: async () => [] };
        return cursor;
      },
    }),
  };
}

test("countQuery() counts on the server with the same filter, skip and limit", async () => {
  const calls = [];
  const adapter = new MongoAdapter({ database: "test" });
  adapter.db = fakeDb(calls);
  const count = await adapter.countQuery("posts", {
    wheres: [{ field: "status", operator: "=", value: "published" }],
    limitValue: 10,
    offsetValue: 5,
  });
  assert.equal(count, 7);
  assert.deepEqual(calls, [
    { name: "posts", op: "count", filter: { $and: [{ status: { $eq: "published" } }] }, options: { skip: 5, limit: 10 } },
  ]);
});

test("query() projects only the selected columns", async () => {
  const calls = [];
  const adapter = new MongoAdapter({ database: "test" });
  adapter.db = fakeDb(calls);
  await adapter.query("posts", { columns: ["id", "title"] });
  await adapter.query("posts", {});
  assert.deepEqual(calls[0].options, { projection: { _id: 0, id: 1, title: 1 } });
  assert.deepEqual(calls[1].options, { projection: { _id: 0 } });
});

test("deleteQuery() deletes with the same filter and needs a condition", async () => {
  const calls = [];
  const adapter = new MongoAdapter({ database: "test" });
  adapter.db = { collection: (name) => ({ deleteMany: async (filter) => (calls.push({ name, filter }), { deletedCount: 2 }) }) };
  assert.equal(await adapter.deleteQuery("jobs", { wheres: [{ field: "status", operator: "=", value: "done" }] }), 2);
  assert.deepEqual(calls, [{ name: "jobs", filter: { $and: [{ status: { $eq: "done" } }] } }]);
  await assert.rejects(() => adapter.deleteQuery("jobs", {}), /at least one where/);
});

test("a value from a client is compared, never read as a query operator", async () => {
  const filters = [];
  const record = (result) => async (filter) => (filters.push(filter), result);
  const adapter = new MongoAdapter({ database: "test" });
  adapter.db = {
    collection: () => ({
      findOne: record(null),
      find: (filter) => (filters.push(filter), { toArray: async () => [] }),
      updateOne: record({}),
      deleteOne: record({}),
      updateMany: record({ modifiedCount: 0 }),
    }),
  };
  const sent = { $ne: null };
  const operations = (value) => [
    () => adapter.get("SELECT * FROM users WHERE id = ?", [value]),
    () => adapter.all("SELECT * FROM users WHERE id = ?", [value]),
    () => adapter.run("UPDATE users SET name = ? WHERE id = ?", ["x", value]),
    () => adapter.run("DELETE FROM users WHERE id = ?", [value]),
    () => adapter.updateWhere("users", { name: "x" }, { id: value }),
  ];
  for (const run of operations(sent)) await run();
  assert.deepEqual(filters, Array(5).fill({ id: { $eq: sent } }));
  assert.deepEqual(adapter.filterOf([{ field: "id", operator: "=", value: sent }]), { $and: [{ id: { $eq: sent } }] });

  // A missing value: MongoDB would match every document without the field.
  for (const run of operations(undefined)) await assert.rejects(run, /The value for "id" is undefined/);
  await assert.rejects(adapter.query("users", { wheres: [{ field: "token", operator: "=", value: undefined }] }), /The value for "token" is undefined/);
  await assert.rejects(adapter.updateWhere("users", { name: "x" }, { $or: [{}] }), /Invalid column name/);
});

test("a row of % in a LIKE pattern is one wildcard", () => {
  const adapter = new MongoAdapter({ database: "test" });
  const [{ name }] = adapter.filterOf([{ field: "name", operator: "LIKE", value: `${"%".repeat(500)}a_%%` }]).$and;
  assert.equal(name.$regex.source, "^.*a..*$");
});
