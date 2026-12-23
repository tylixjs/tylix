import { DatabaseAdapter } from './DatabaseAdapter.js';

export interface MysqlAdapterOptions {
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
    /** true: TLS, with the certificate and host name checked. Or Node's TLS options, or a mysql2 profile name. */
    ssl?: boolean | string | Record<string, unknown>;
    /** File with the CA certificate to trust. Turns TLS on unless `ssl` is false. */
    sslCa?: string;
    /** Without TLS: ask the server for its public key to log in. Default: only on loopback hosts. */
    allowPublicKeyRetrieval?: boolean;
    /** Without TLS: the server's public key (PEM). */
    serverPublicKey?: string;
    /** Most connections open at once (DATABASE_POOL_MAX). Default 10. */
    poolMax?: number;
    queryTimeoutMs?: number;
    connectTimeoutMs?: number;
}

export declare class MysqlAdapter extends DatabaseAdapter {
    constructor(options?: MysqlAdapterOptions);
}

export declare function toMysqlDateTime(value: unknown): unknown;