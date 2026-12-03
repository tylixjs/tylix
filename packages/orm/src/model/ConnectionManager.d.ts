import type { DatabaseAdapter } from '../adapters/DatabaseAdapter.js';

export declare const ConnectionManager: {
    setAdapter(adapter: DatabaseAdapter): void;
    getAdapter(): DatabaseAdapter;
    reset(): void;
};
/** Runs fn in a transaction on the app's database (committed when it resolves, rolled back when it throws). Not on MongoDB. */
export declare function transaction<T>(fn: () => Promise<T>): Promise<T>;
