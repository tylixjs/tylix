import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "./loadConfig.js";

test("returns default sqlite config when no tylix.config.js exists", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tylix-config-test-"));
  const config = await loadConfig(tmpDir);

  assert.equal(config.database.driver, "sqlite");
  assert.equal(config.database.filename, "database.sqlite");

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("merges user tylix.config.js over defaults", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tylix-config-test-"));

  await fs.writeFile(
    path.join(tmpDir, "tylix.config.js"),
    `export default {
      database: {
        driver: "sqlite",
        filename: "custom.sqlite",
      },
    };`
  );

  const config = await loadConfig(tmpDir);
  assert.equal(config.database.filename, "custom.sqlite");

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("includes default auth config when no tylix.config.js exists", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tylix-config-test-"));
  const config = await loadConfig(tmpDir);

  assert.equal(config.auth.secret, "tylix-dev-secret-change-me");
  assert.equal(config.auth.tokenExpiresInSeconds, 15 * 60);

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("merges user-provided auth config over defaults", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tylix-config-test-"));

  await fs.writeFile(
    path.join(tmpDir, "tylix.config.js"),
    `export default {
      auth: {
        secret: "my-custom-secret",
      },
    };`
  );

  const config = await loadConfig(tmpDir);
  assert.equal(config.auth.secret, "my-custom-secret");
  assert.equal(config.auth.tokenExpiresInSeconds, 15 * 60);

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("MySQL and MariaDB read their TLS settings from the environment", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tylix-config-test-"));
  const set = {
    DATABASE_DRIVER: "mysql",
    DATABASE_SSL: "true",
    DATABASE_SSL_CA: "certs/ca.pem",
    DATABASE_ALLOW_PUBLIC_KEY_RETRIEVAL: "false",
  };
  const before = Object.fromEntries(Object.keys(set).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, set);
    for (const driver of ["mysql", "mariadb"]) {
      process.env.DATABASE_DRIVER = driver;
      const { database } = await loadConfig(tmpDir);
      assert.equal(database.ssl, true);
      assert.equal(database.sslCa, "certs/ca.pem");
      assert.equal(database.allowPublicKeyRetrieval, false);
    }
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("TYLIX_DB_READ_ONLY opens the database read-only, as on Rust and Go", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tylix-config-test-"));
  const before = process.env.TYLIX_DB_READ_ONLY;
  try {
    for (const [value, expected] of [["1", true], ["true", true], ["0", undefined], ["", undefined]]) {
      process.env.TYLIX_DB_READ_ONLY = value;
      assert.equal((await loadConfig(tmpDir)).database.readOnly, expected, value);
    }
  } finally {
    if (before === undefined) delete process.env.TYLIX_DB_READ_ONLY;
    else process.env.TYLIX_DB_READ_ONLY = before;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("DATABASE_POOL_MAX sizes the connection pool, as on Rust and Go", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tylix-config-test-"));
  const keys = ["DATABASE_DRIVER", "DATABASE_POOL_MAX"];
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.DATABASE_POOL_MAX = "25";
    for (const driver of ["mysql", "mariadb", "postgres", "cockroach", "mongodb"]) {
      process.env.DATABASE_DRIVER = driver;
      assert.equal((await loadConfig(tmpDir)).database.poolMax, 25, driver);
    }
    process.env.DATABASE_DRIVER = "sqlite";
    assert.equal((await loadConfig(tmpDir)).database.poolMax, undefined);
    process.env.DATABASE_DRIVER = "postgres";
    process.env.DATABASE_POOL_MAX = "0";
    await assert.rejects(loadConfig(tmpDir), /DATABASE_POOL_MAX must be a whole number above 0, got "0"\./);
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("DATABASE_QUERY_TIMEOUT_MS and DATABASE_REPLICA_HOSTS are read, and checked", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tylix-config-test-"));
  const keys = ["DATABASE_DRIVER", "DATABASE_QUERY_TIMEOUT_MS", "DATABASE_REPLICA_HOSTS"];
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.DATABASE_QUERY_TIMEOUT_MS = "5000";
    process.env.DATABASE_REPLICA_HOSTS = "db2, db3:5433,[::1]:5434";
    for (const driver of ["mysql", "mariadb", "postgres", "cockroach"]) {
      process.env.DATABASE_DRIVER = driver;
      const { database } = await loadConfig(tmpDir);
      assert.equal(database.queryTimeoutMs, 5000, driver);
      assert.deepEqual(database.replicas, [{ host: "db2" }, { host: "db3", port: 5433 }, { host: "::1", port: 5434 }], driver);
    }
    process.env.DATABASE_REPLICA_HOSTS = "db2:nope";
    await assert.rejects(loadConfig(tmpDir), /DATABASE_REPLICA_HOSTS has a bad port: "db2:nope"\./);
    process.env.DATABASE_REPLICA_HOSTS = "";
    process.env.DATABASE_QUERY_TIMEOUT_MS = "-1";
    await assert.rejects(loadConfig(tmpDir), /DATABASE_QUERY_TIMEOUT_MS must be a whole number, 0 or more, got "-1"\./);
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
