import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SqliteAdapter } from "../adapters/SqliteAdapter.js";
import { ConnectionManager } from "./ConnectionManager.js";
import { Model } from "./Model.js";
import { belongsTo, hasMany, hasOne } from "./relations.js";
import { onQuery } from "../instrumentation.js";

class Post extends Model {
  static table = "posts";
  static fillable = ["title"];
}

class Comment extends Model {
  static table = "comments";
  static fillable = ["content", "post_id"];
}

let tmpDir;
let adapter;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tylix-relations-test-"));
  adapter = new SqliteAdapter({ filename: path.join(tmpDir, "test.sqlite") });
  await adapter.connect();

  await adapter.run(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      created_at TEXT,
      updated_at TEXT
    )
  `);

  await adapter.run(`
    CREATE TABLE comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT,
      post_id INTEGER,
      created_at TEXT,
      updated_at TEXT
    )
  `);

  ConnectionManager.setAdapter(adapter);
});

afterEach(async () => {
  await adapter.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
  ConnectionManager.reset();
});

test("belongsTo() loads the parent row via foreign key", async () => {
  const post = await Post.create({ title: "Hello" });
  const comment = await Comment.create({ content: "Nice post!", post_id: post.id });

  const loadedPost = await Comment.belongsTo(comment, "post_id", Post);
  assert.equal(loadedPost.title, "Hello");
});

test("belongsTo() returns null when foreign key is missing", async () => {
  const orphan = { content: "no post", post_id: null };
  const result = await Comment.belongsTo(orphan, "post_id", Post);
  assert.equal(result, null);
});

test("hasMany() loads all child rows for a parent", async () => {
  const post = await Post.create({ title: "Popular Post" });
  await Comment.create({ content: "First!", post_id: post.id });
  await Comment.create({ content: "Second!", post_id: post.id });
  await Comment.create({ content: "Unrelated", post_id: 9999 });

  const comments = await Post.hasMany(post, Comment, "post_id");
  assert.equal(comments.length, 2);
  assert.equal(comments[0].content, "First!");
  assert.equal(comments[1].content, "Second!");
});

test("hasMany() returns an empty array when there are no children", async () => {
  const post = await Post.create({ title: "Lonely Post" });
  const comments = await Post.hasMany(post, Comment, "post_id");
  assert.deepEqual(comments, []);
});

test("with() loads declared relations in one query each, nested too", async () => {
  await adapter.run(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, created_at TEXT, updated_at TEXT)`);
  await adapter.run(`ALTER TABLE comments ADD COLUMN user_id INTEGER`);
  class User extends Model {
    static table = "users";
    static fillable = ["name"];
  }
  class Note extends Model {
    static table = "comments";
    static fillable = ["content", "post_id", "user_id"];
    static relations = { author: belongsTo(User, "user_id") };
  }
  class Article extends Model {
    static table = "posts";
    static fillable = ["title"];
    static relations = {
      comments: hasMany(() => Note, "post_id"),
      first: hasOne(() => Note, "post_id"),
    };
  }
  const ann = await User.create({ name: "Ann" });
  const posts = [];
  for (let i = 0; i < 5; i++) posts.push(await Article.create({ title: `p${i}` }));
  for (const post of posts.slice(0, 4)) {
    await Note.create({ content: `on ${post.title}`, post_id: post.id, user_id: ann.id });
    await Note.create({ content: `again ${post.title}`, post_id: post.id, user_id: null });
  }

  const queries = [];
  const stop = onQuery((e) => queries.push(e.sql));
  let loaded;
  try {
    loaded = await Article.query().orderBy("id").with("comments.author", "first").get();
  } finally {
    stop();
  }
  // posts, comments, their authors, and first: one query each
  assert.equal(queries.length, 4, queries.join("\n"));
  assert.equal(loaded[0].comments.length, 2);
  assert.equal(loaded[0].comments[0].author.name, "Ann");
  assert.equal(loaded[0].comments[1].author, null);
  assert.equal(loaded[0].first.content, "on p0");
  assert.deepEqual(loaded[4].comments, []);
  assert.equal(loaded[4].first, null);

  // load() on rows already read; a single row works too.
  const one = await Article.find(posts[1].id);
  await Article.load(one, "comments");
  assert.equal(one.comments.length, 2);

  const page = await Article.paginate({ limit: 2, with: ["comments"] });
  assert.equal(page.data[0].comments.length, 2);

  await assert.rejects(Article.query().with("tags").get(), /Article has no relation "tags" \(it has comments, first\)/);
});
