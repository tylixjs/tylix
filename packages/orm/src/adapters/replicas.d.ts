import type { DatabaseAdapter } from './DatabaseAdapter.js';
import type { DatabaseConfig } from './AdapterFactory.js';

/** Makes `primary` the app's database, with the replicas in `config.replicas` for replica(). */
export declare function useDatabase(primary: DatabaseAdapter, config: DatabaseConfig, create: (config: DatabaseConfig) => DatabaseAdapter): DatabaseAdapter;
