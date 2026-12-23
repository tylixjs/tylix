import { AsyncLocalStorage } from "node:async_hooks";

let activeAdapter = null;
let replicaAdapter = null;
// Set while the current code runs inside replica().
const onReplica = new AsyncLocalStorage();

export const ConnectionManager = {
  // `replicas`: what replica() reads through (adapters/replicas.js).
  setAdapter(adapter, replicas = null) {
    activeAdapter = adapter;
    replicaAdapter = replicas;
  },

  getAdapter() {
    if (!activeAdapter) {
      throw new Error(
        "No database adapter configured. Call ConnectionManager.setAdapter() before using models."
      );
    }
    if (replicaAdapter !== null && onReplica.getStore()) return replicaAdapter;
    return activeAdapter;
  },

  // Remembers the current database; the function it returns puts it back.
  // For a command that opens and closes one of its own meanwhile.
  keep() {
    const kept = [activeAdapter, replicaAdapter];
    return () => {
      [activeAdapter, replicaAdapter] = kept;
    };
  },

  reset() {
    activeAdapter = null;
    replicaAdapter = null;
  },
};

/**
 * Runs fn in a transaction on the app's database: committed when it
 * resolves, rolled back when it throws. Every model call fn makes (and
 * whatever it awaits) is part of it; other requests running meanwhile are
 * not. A transaction() inside another joins it.
 *
 *   await transaction(async () => {
 *     await Account.update(from.id, { balance: from.balance - amount })
 *     await Account.update(to.id, { balance: to.balance + amount })
 *   })
 *
 * SQLite, PostgreSQL, CockroachDB, MySQL and MariaDB. Not MongoDB.
 */
export async function transaction(fn) {
  const adapter = ConnectionManager.getAdapter();
  if (typeof adapter.transaction !== "function") {
    throw new Error(`transaction() is not supported on ${adapter.driverName ?? "this database"}.`);
  }
  return adapter.transaction(fn);
}

/**
 * Runs fn with every model call it makes (and whatever it awaits) reading
 * from the database's read replicas (DATABASE_REPLICA_HOSTS). For reads that
 * may be a moment behind: a list, a report, a search.
 *
 *   const posts = await replica(() => Post.query().latest().get())
 *
 * Each statement goes to the next replica. One that can't be reached is
 * skipped for 10 s; with none left, the database itself answers. Inside a
 * transaction(), reads stay in it. Writes fail. Without replicas, fn runs on
 * the database itself.
 */
export async function replica(fn) {
  return onReplica.run(true, fn);
}
