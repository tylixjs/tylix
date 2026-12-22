import type { WhereClause, QueryDescriptor } from './types.js';

export declare class QueryBuilder<TRow> {
    constructor(ModelClass: { getAdapter(): unknown; getTable(): string });

    where(field: string, value: unknown): this;
    where(field: string, operator: WhereClause['operator'], value: unknown): this;
    whereNull(field: string): this;
    whereNotNull(field: string): this;
    whereIn(field: string, values: readonly unknown[]): this;
    whereNotIn(field: string, values: readonly unknown[]): this;
    orderBy(field: string, direction?: 'ASC' | 'DESC'): this;
    latest(column?: string): this;
    oldest(column?: string): this;
    select(...columns: (string | string[])[]): this;
    limit(value: number): this;
    offset(value: number): this;
    toDescriptor(): QueryDescriptor;

    /** Relations to load with the rows, each in one query: with("author", "comments.author"). */
    with(...relations: (string | string[])[]): this;
    get(): Promise<TRow[]>;
    /** The rows one at a time, read `size` (default 1000) per query, for tables too long to load at once. */
    each(size?: number): AsyncGenerator<TRow, void, unknown>;
    first(): Promise<TRow | null>;
    count(): Promise<number>;
    pluck(column: string): Promise<unknown[]>;
    pluck(column: string, keyColumn: string): Promise<Record<string, unknown>>;
    exists(): Promise<boolean>;
    /** Deletes every matching row (at least one where() needed); observers don't run. Resolves to how many. */
    delete(): Promise<number>;
}