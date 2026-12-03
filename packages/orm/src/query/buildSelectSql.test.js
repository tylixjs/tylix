import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCountSql, buildSelectSql } from "./buildSelectSql.js";

test("builds a plain SELECT with no conditions", () => {
  const { sql, params } = buildSelectSql("posts", {});
  assert.equal(sql, "SELECT * FROM posts");
  assert.deepEqual(params, []);
});

test("builds a WHERE clause with = operator", () => {
  const { sql, params } = buildSelectSql("posts", {
    wheres: [{ field: "status", operator: "=", value: "published" }],
  });
  assert.equal(sql, "SELECT * FROM posts WHERE status = ?");
  assert.deepEqual(params, ["published"]);
});

test("builds multiple WHERE clauses joined by AND", () => {
  const { sql, params } = buildSelectSql("posts", {
    wheres: [
      { field: "status", operator: "=", value: "published" },
      { field: "views", operator: ">", value: 100 },
    ],
  });
  assert.equal(sql, "SELECT * FROM posts WHERE status = ? AND views > ?");
  assert.deepEqual(params, ["published", 100]);
});

test("builds an ORDER BY clause", () => {
  const { sql } = buildSelectSql("posts", {
    orders: [{ field: "created_at", direction: "DESC" }],
  });
  assert.equal(sql, "SELECT * FROM posts ORDER BY created_at DESC");
});

test("inlines LIMIT and OFFSET as validated integers, not placeholders", () => {
  const { sql, params } = buildSelectSql("posts", { limitValue: 10, offsetValue: 20 });
  assert.equal(sql, "SELECT * FROM posts LIMIT 10 OFFSET 20");
  assert.deepEqual(params, []);
});

test("combines where, orderBy, and limit together", () => {
  const { sql, params } = buildSelectSql("posts", {
    wheres: [{ field: "status", operator: "=", value: "published" }],
    orders: [{ field: "created_at", direction: "ASC" }],
    limitValue: 5,
  });
  assert.equal(sql, "SELECT * FROM posts WHERE status = ? ORDER BY created_at ASC LIMIT 5");
  assert.deepEqual(params, ["published"]);
});

test("throws on an unsupported operator", () => {
  // Operators come from code, but a value that slipped through from user
  // input must never be pasted into SQL.
  for (const operator of ["REGEXP", "BETWEEN", "= 1 OR 1 = 1 --", "ILIKE"]) {
    assert.throws(
      () => buildSelectSql("posts", { wheres: [{ field: "x", operator, value: "y" }] }),
      /Unsupported where operator/,
      operator
    );
  }
});

test("LIKE uses a placeholder and the adapter's LIKE flavour", () => {
  const where = { wheres: [{ field: "title", operator: "like", value: "%tylix%" }] };

  const mysql = buildSelectSql("posts", where);
  assert.equal(mysql.sql, "SELECT * FROM posts WHERE title LIKE ?");
  assert.deepEqual(mysql.params, ["%tylix%"]);

  // PostgreSQL's LIKE is case-sensitive, so its adapter asks for ILIKE.
  const postgres = buildSelectSql("posts", where, { likeOperator: "ILIKE" });
  assert.equal(postgres.sql, "SELECT * FROM posts WHERE title ILIKE ?");

  assert.throws(() => buildSelectSql("posts", where, { likeOperator: "SIMILAR TO" }), /Unsupported likeOperator/);
});

test("selects only the named columns", () => {
  const { sql } = buildSelectSql("posts", { columns: ["id", "title"] });
  assert.equal(sql, "SELECT id, title FROM posts");
});

test("rejects a column name that isn't a plain identifier", () => {
  assert.throws(() => buildSelectSql("posts", { columns: ["id; DROP TABLE posts"] }), /Invalid column name/);
});

test("builds a COUNT(*) with the same WHERE and no ORDER BY", () => {
  const { sql, params } = buildCountSql("posts", {
    wheres: [{ field: "status", operator: "=", value: "published" }],
    orders: [{ field: "id", direction: "DESC" }],
  });
  assert.equal(sql, "SELECT COUNT(*) AS count FROM posts WHERE status = ?");
  assert.deepEqual(params, ["published"]);
});

test("counts through a subquery when there is a limit or offset", () => {
  const { sql } = buildCountSql("posts", { limitValue: 10, offsetValue: 20 });
  assert.equal(sql, "SELECT COUNT(*) AS count FROM (SELECT 1 AS one FROM posts LIMIT 10 OFFSET 20) AS counted");
});

test("COUNT uses ILIKE when asked", () => {
  const { sql } = buildCountSql("posts", { wheres: [{ field: "title", operator: "like", value: "%a%" }] }, { likeOperator: "ILIKE" });
  assert.equal(sql, "SELECT COUNT(*) AS count FROM posts WHERE title ILIKE ?");
});
