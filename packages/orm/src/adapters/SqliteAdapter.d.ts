import { DatabaseAdapter } from './DatabaseAdapter.js';

export interface SqliteAdapterOptions {
    filename?: string;
    /** How long to wait for another process's write (ms). Default 5000. */
    busyTimeoutMs?: number;
    /** 'wal' (default): reads don't wait for other processes' writes. null keeps the file's mode. */
    journalMode?: 'wal' | 'delete' | 'truncate' | 'persist' | 'memory' | 'off' | null;
}

export declare class SqliteAdapter extends DatabaseAdapter {
    constructor(options?: SqliteAdapterOptions);
}