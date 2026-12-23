import { DatabaseAdapter } from './DatabaseAdapter.js';

export interface PostgresAdapterOptions {
    /** Most connections open at once (DATABASE_POOL_MAX). Default 10. */
    poolMax?: number;
    queryTimeoutMs?: number;
    connectTimeoutMs?: number;
    connectionString?: string;
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
}

export declare class PostgresAdapter extends DatabaseAdapter {
    constructor(options?: PostgresAdapterOptions);
    /** LISTEN on a connection of its own; onEnd() when it is lost. PostgreSQL only, not CockroachDB. */
    listen(channel: string, onMessage: (payload: string) => void, onEnd?: () => void): Promise<{ close(): Promise<void> }>;
}

export declare function toPositionalPlaceholders(sql: string): string;
export declare function ensureReturningId(sql: string): string;