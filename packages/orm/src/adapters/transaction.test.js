import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SqliteAdapter } from "./SqliteAdapter.js";
import { ConnectionManager, transaction } from "../model/ConnectionManager.js";
import { Model } from "../model/Model.js";

class Account extends Model {
  static table = "accounts";
  static fillable = ["name", "balance"];
  static timestamps = false;
}

let adapter;
const tick = () => new Promise((r) => setTimeout(r, 5));
const names = async () => (await Account.query().orderBy("id").get()).map((a) => a.name);

beforeEach(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tylix-tx-"));
  adapter = await new SqliteAdapter({ filename: path.join(dir, "app.sqlite") }).connect();
  await adapter.run("CREATE TABLE accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, balance INTEGER)");
  ConnectionManager.setAdapter(adapter);
});

afterEach(async () => {
  await adapter.close();
});

test("commits when fn resolves, rolls back when it throws", async () => {
  await transaction(async () => {
    await Account.create({ name: "kept", balance: 1 });
  });
  await assert.rejects(
    transaction(async () => {
      await Account.create({ name: "rolled back", balance: 1 });
      throw new Error("nope");
    }),
    /nope/,
  );
  assert.deepEqual(await names(), ["kept"]);
});

test("another request's statements wait instead of joining the transaction", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const tx = transaction(async () => {
    await Account.create({ name: "in tx", balance: 1 });
    await gate;
    throw new Error("roll back");
  });
  await tick();

  // Another request, while the transaction is open.
  let readDuringTx = null;
  const otherRead = Account.query().get().then((rows) => (readDuringTx = rows.map((r) => r.name)));
  const otherWrite = Account.create({ name: "other request", balance: 2 });
  await tick();
  assert.equal(readDuringTx, null, "the read waits for the transaction to end");

  release();
  await assert.rejects(tx, /roll back/);
  await otherWrite;
  await otherRead;
  assert.deepEqual(readDuringTx, [], "it never saw the uncommitted row");
  assert.deepEqual(await names(), ["other request"], "the other write survived the rollback");
});

test("transactions take turns, and a nested one joins the outer", async () => {
  const order = [];
  const a = transaction(async () => {
    order.push("a start");
    await tick();
    await transaction(async () => {
      await Account.create({ name: "a nested", balance: 1 });
    });
    order.push("a end");
  });
  const b = transaction(async () => {
    order.push("b start");
    await Account.create({ name: "b", balance: 1 });
    order.push("b end");
  });
  await Promise.all([a, b]);
  assert.deepEqual(order, ["a start", "a end", "b start", "b end"]);
  assert.deepEqual(await names(), ["a nested", "b"]);

  await assert.rejects(
    transaction(async () => {
      await Account.create({ name: "outer", balance: 1 });
      await transaction(async () => {
        await Account.create({ name: "inner", balance: 1 });
      });
      throw new Error("outer fails");
    }),
    /outer fails/,
  );
  assert.deepEqual(await names(), ["a nested", "b"], "the nested work rolls back with the outer");
});
