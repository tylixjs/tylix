import type { DatabaseAdapter } from '../adapters/DatabaseAdapter.js';

export declare const ConnectionManager: {
    setAdapter(adapter: DatabaseAdapter, replicas?: DatabaseAdapter | null): void;
    getAdapter(): DatabaseAdapter;
    /** Remembers the current database; the function it returns puts it back. */
    keep(): () => void;
    reset(): void;
};
/** Runs fn in a transaction on the app's database (committed when it resolves, rolled back when it throws). Not on MongoDB. */
export declare function transaction<T>(fn: () => Promise<T>): Promise<T>;
/** Runs fn with its model calls reading from the read replicas (DATABASE_REPLICA_HOSTS); on the database itself without any. Writes inside it fail. */
export declare function replica<T>(fn: () => Promise<T>): Promise<T>;
