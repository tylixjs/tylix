import type { DatabaseAdapter } from "../adapters/DatabaseAdapter.js";

export interface ColumnInfo {
  name: string;
  /** As the database names it: "integer", "character varying(255)", ... */
  type: string;
  nullable: boolean;
  default: string | null;
  key: "primary" | "unique" | "foreign" | "index" | "";
}
export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
}
export interface ForeignKeyInfo {
  /** null on SQLite, which doesn't keep names. */
  name: string | null;
  columns: string[];
  table: string;
  references: string[];
  onDelete: string;
}

/** A table's columns. Throws when there is no such table. MongoDB: the fields of up to 100 documents. */
export declare function tableColumns(adapter: DatabaseAdapter, table: string): Promise<ColumnInfo[]>;
export declare function tableIndexes(adapter: DatabaseAdapter, table: string): Promise<IndexInfo[]>;
/** Always empty on MongoDB. */
export declare function tableForeignKeys(adapter: DatabaseAdapter, table: string): Promise<ForeignKeyInfo[]>;
