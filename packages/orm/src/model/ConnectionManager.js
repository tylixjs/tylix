let activeAdapter = null;

export const ConnectionManager = {
  setAdapter(adapter) {
    activeAdapter = adapter;
  },

  getAdapter() {
    if (!activeAdapter) {
      throw new Error(
        "No database adapter configured. Call ConnectionManager.setAdapter() before using models."
      );
    }
    return activeAdapter;
  },

  reset() {
    activeAdapter = null;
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
